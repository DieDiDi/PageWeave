const randomUUID = () => globalThis.crypto.randomUUID();

const GAP = 10;
const HEADING_HEIGHT = 34;

const PRESET_COUNTS = {
  two: 2,
  three: 3,
  grid: 4,
  wide: 3,
};

function makeSlot(file = null, id = randomUUID()) {
  return { id, file: file || null };
}

function makeLeaf(slot) {
  return { id: randomUUID(), slot, axis: 'horizontal', children: [], weights: [] };
}

function makeBranch(axis, children, weights = null) {
  return {
    id: randomUUID(),
    slot: null,
    axis,
    children,
    weights: weights ? [...weights] : children.map(() => 1),
  };
}

function cloneNode(node) {
  if (!node) return null;
  if (node.slot) return { ...node, slot: { ...node.slot } };
  return {
    ...node,
    children: node.children.map(cloneNode),
    weights: [...node.weights],
  };
}

function collectSlots(node, out = []) {
  if (!node) return out;
  if (node.slot) {
    out.push(node.slot);
    return out;
  }
  for (const child of node.children) collectSlots(child, out);
  return out;
}

function updateNode(node, targetId, mutator) {
  if (!node) return false;
  if (node.id === targetId || node.slot?.id === targetId) {
    mutator(node);
    return true;
  }
  for (let i = 0; i < node.children.length; i++) {
    if (updateNode(node.children[i], targetId, mutator)) return true;
  }
  return false;
}

function deleteSlotFromNode(node, targetSlotId) {
  if (!node) return null;
  if (node.slot) return node.slot.id === targetSlotId ? null : node;
  const nextChildren = [];
  const nextWeights = [];
  for (let i = 0; i < node.children.length; i++) {
    const kept = deleteSlotFromNode(node.children[i], targetSlotId);
    if (kept) {
      nextChildren.push(kept);
      nextWeights.push(node.weights[i]);
    }
  }
  if (nextChildren.length === 0) return null;
  if (nextChildren.length === 1) return nextChildren[0];
  return { ...node, children: nextChildren, weights: nextWeights };
}

function measureNode(node, rect, gap, result) {
  if (!node) return;
  if (node.slot) {
    result.cells.push({
      id: node.slot.id,
      slot: { ...node.slot },
      frame: { ...rect },
      body: {
        x: rect.x + 1,
        y: rect.y + HEADING_HEIGHT + 1,
        width: Math.max(0, rect.width - 2),
        height: Math.max(0, rect.height - HEADING_HEIGHT - 2),
      },
    });
    return;
  }
  const horizontal = node.axis === 'horizontal';
  const length = horizontal ? rect.width : rect.height;
  const count = node.children.length;
  const spacing = Math.min(gap, length / (2 * count));
  const space = Math.max(0, length - spacing * (count - 1));
  const sum = node.weights.reduce((a, b) => a + b, 0) || 1;
  let cursor = 0;
  let previous = 0;
  let cumulative = 0;

  const segment = (offset, size) =>
    horizontal
      ? { x: rect.x + offset, y: rect.y, width: size, height: rect.height }
      : { x: rect.x, y: rect.y + offset, width: rect.width, height: size };

  for (let i = 0; i < count; i++) {
    cumulative += node.weights[i];
    const end =
      i === count - 1
        ? length
        : Math.min(length, Math.round((space * cumulative) / sum) + spacing * i);
    const width = Math.max(0, end - cursor);
    if (i > 0) {
      result.dividers.push({
        key: `${node.id}:${i}`,
        nodeId: node.id,
        index: i,
        axis: node.axis,
        frame: segment(cursor - spacing, spacing),
        before: previous,
        after: width,
        weight: node.weights[i - 1] + node.weights[i],
      });
    }
    measureNode(node.children[i], segment(cursor, width), gap, result);
    previous = width;
    cursor = end + spacing;
  }
}

class DocumentPreviewLayout {
  constructor(state = null) {
    this.root = state?.root ? cloneNode(state.root) : null;
    this.preset = state?.preset || null;
  }

  clone() {
    return new DocumentPreviewLayout({ root: this.root, preset: this.preset });
  }

  toJSON() {
    return { root: this.root, preset: this.preset };
  }

  get slots() {
    const list = collectSlots(this.root, []);
    if (this.preset === 'grid' && list.length === 4) {
      return [list[0], list[2], list[1], list[3]];
    }
    return list;
  }

  get files() {
    return this.slots.map((s) => s.file).filter(Boolean);
  }

  geometry(rect, gap = GAP) {
    const res = { cells: [], dividers: [] };
    measureNode(this.root, rect, gap, res);
    return res;
  }

  computeFrames(width, height, split = false, sourceWidth = null) {
    const bounds = { x: 0, y: 0, width, height };
    const requested = sourceWidth ?? Math.min(485, Math.max(280, Math.round(width * 0.32)));
    const minimum = Math.min(210, width * 0.35);
    const code = split
      ? Math.round(Math.min(Math.max(minimum, requested), width - Math.min(248, width * 0.48)))
      : 0;
    const source = split ? { x: width - code, y: 0, width: code, height } : null;
    const sourceBody = source
      ? {
          x: source.x + 1,
          y: HEADING_HEIGHT,
          width: Math.max(0, source.width - 1),
          height: Math.max(0, source.height - HEADING_HEIGHT),
        }
      : null;
    const leftRect = {
      x: GAP,
      y: GAP,
      width: Math.max(0, width - code - 2 * GAP),
      height: Math.max(0, height - 2 * GAP),
    };
    const board = this.geometry(leftRect, GAP);
    return { bounds, board, source, sourceBody, gap: GAP, heading: HEADING_HEIGHT };
  }

  resize(dividerSnapshot, translation) {
    updateNode(this.root, dividerSnapshot.nodeId, (node) => {
      const idx = dividerSnapshot.index;
      if (idx <= 0 || idx >= node.weights.length) return;
      const length = dividerSnapshot.before + dividerSnapshot.after;
      if (length <= 0) return;
      const minimum = Math.min(dividerSnapshot.axis === 'horizontal' ? 145 : 98, length / 3);
      const size = Math.max(minimum, Math.min(length - minimum, dividerSnapshot.before + translation));
      node.weights[idx - 1] = (dividerSnapshot.weight * size) / length;
      node.weights[idx] = dividerSnapshot.weight - node.weights[idx - 1];
    });
  }

  reset(nodeId) {
    const isWideRoot = this.preset === 'wide' && this.root?.id === nodeId;
    updateNode(this.root, nodeId, (node) => {
      node.weights = isWideRoot ? [0.41, 0.59] : node.children.map(() => 1);
    });
  }

  arrange(choice, activeFile, candidates = []) {
    const count = PRESET_COUNTS[choice];
    if (!count) return;
    const seen = new Set();
    const chosen = [];
    for (const f of [...this.files, ...candidates]) {
      if (f && !seen.has(f)) {
        seen.add(f);
        chosen.push(f);
        if (chosen.length === count) break;
      }
    }
    if (activeFile && !chosen.includes(activeFile)) {
      if (chosen.length === count) chosen.pop();
      chosen.push(activeFile);
    }
    const previous = this.slots;
    const cell = (file) => {
      const existing = file ? previous.find((s) => s.file === file) : null;
      return makeLeaf(existing ? { ...existing } : makeSlot(file));
    };

    if (choice === 'wide') {
      const primary = activeFile || chosen[0] || null;
      const refs = chosen.filter((f) => f !== primary);
      this.root = makeBranch(
        'horizontal',
        [makeBranch('vertical', [cell(refs[0] || null), cell(refs[1] || null)]), cell(primary)],
        [0.41, 0.59],
      );
    } else {
      const cells = Array.from({ length: count }, (_, i) => cell(chosen[i] || null));
      if (choice === 'grid') {
        this.root = makeBranch('horizontal', [
          makeBranch('vertical', [cells[0], cells[2]]),
          makeBranch('vertical', [cells[1], cells[3]]),
        ]);
      } else {
        this.root = makeBranch('horizontal', cells);
      }
    }
    this.preset = choice;
  }

  setSingle(file) {
    const existing = file ? this.slots.find((s) => s.file === file) : null;
    this.root = makeLeaf(existing ? { ...existing } : makeSlot(file));
    this.preset = null;
  }

  place(file, { replacing = null, target = null, edge = null, adding = false } = {}) {
    const list = this.slots;
    const from = list.find((s) => s.file === file);
    if (from) {
      if (target && target !== from.id) {
        const to = list.find((s) => s.id === target);
        if (to) {
          const toFile = to.file;
          updateNode(this.root, from.id, (n) => (n.slot.file = toFile));
          updateNode(this.root, to.id, (n) => (n.slot.file = file));
        }
      }
      return;
    }
    if (!this.root) {
      this.root = makeLeaf(makeSlot(file));
      this.preset = null;
      return;
    }
    if (target) {
      const to = list.find((s) => s.id === target);
      if (to) {
        if (!to.file || !edge) {
          updateNode(this.root, target, (n) => (n.slot.file = file));
        } else {
          this.split(target, file, edge);
        }
        return;
      }
    }
    const empty = list.find((s) => !s.file);
    if (empty) {
      updateNode(this.root, empty.id, (n) => (n.slot.file = file));
      return;
    }
    if (adding && list.length < 4) {
      const choice = list.length === 1 ? 'two' : list.length === 2 ? 'three' : 'grid';
      this.arrange(choice, file, [file]);
      return;
    }
    const dest = (replacing && list.find((s) => s.file === replacing)) || list[0];
    if (dest) {
      if (adding) this.split(dest.id, file, 'bottom');
      else updateNode(this.root, dest.id, (n) => (n.slot.file = file));
    }
  }

  split(slotId, file, edge) {
    updateNode(this.root, slotId, (oldNode) => {
      const oldCopy = cloneNode(oldNode);
      const nextLeaf = makeLeaf(makeSlot(file));
      const axis = edge === 'top' || edge === 'bottom' ? 'vertical' : 'horizontal';
      const children = edge === 'top' || edge === 'left' ? [nextLeaf, oldCopy] : [oldCopy, nextLeaf];
      Object.assign(oldNode, {
        slot: null,
        axis,
        children,
        weights: [1, 1],
      });
    });
    this.preset = null;
  }

  remove(slotId) {
    this.root = deleteSlotFromNode(this.root, slotId);
    this.preset =
      this.root &&
      !this.root.slot &&
      this.root.axis === 'horizontal' &&
      this.root.children.length === 2 &&
      this.slots.length === 2
        ? 'two'
        : null;
  }

  keepDropTarget() {
    if (!this.root) this.root = makeLeaf(makeSlot(null));
  }
}

function hitTestDropDestination(file, point, cells) {
  const cell = cells.find(
    (c) =>
      point.x >= c.frame.x &&
      point.x <= c.frame.x + c.frame.width &&
      point.y >= c.frame.y &&
      point.y <= c.frame.y + c.frame.height,
  );
  if (!cell || cell.slot.file === file) return null;
  const r = cell.frame;
  if (!cell.slot.file || cells.some((c) => c.slot.file === file)) {
    return {
      file,
      slot: cell.id,
      edge: null,
      rect: { ...r },
      label: !cell.slot.file ? '加入预览' : '交换位置',
    };
  }
  const rx = (point.x - r.x) / Math.max(1, r.width);
  const ry = (point.y - r.y) / Math.max(1, r.height);
  if (Math.min(ry, 1 - ry) < Math.min(0.25, rx, 1 - rx)) {
    const top = ry < 0.5;
    return {
      file,
      slot: cell.id,
      edge: top ? 'top' : 'bottom',
      rect: {
        x: r.x,
        y: top ? r.y : r.y + r.height / 2,
        width: r.width,
        height: r.height / 2,
      },
      label: '分屏预览',
    };
  }
  const left = rx < 0.25;
  return {
    file,
    slot: cell.id,
    edge: left ? 'left' : 'right',
    rect: {
      x: left ? r.x : r.x + r.width / 2,
      y: r.y,
      width: r.width / 2,
      height: r.height,
    },
    label: '分屏预览',
  };
}

module.exports = {
  GAP,
  HEADING_HEIGHT,
  DocumentPreviewLayout,
  hitTestDropDestination,
};
