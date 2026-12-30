import {
  CATEGORY_COLORS,
  RECOMMENDED_CATEGORY_ICONS,
  ALL_CATEGORY_ICONS,
  resolveCategoryTint,
  makeIcon,
  makePreviewPresetSvg,
  makeGripSvg,
} from './category-icons.js';
import { DocumentPreviewLayout, hitTestDropDestination } from './layout-tree.cjs';
import './ui.css';

const $ = (sel) => document.querySelector(sel);
const api = (method, data) => window.pw.call(method, data);

function cleanError(err) {
  return String(err?.message || err).replace(/^Error invoking remote method .*?: Error: /, '');
}

let toastTimer = null;
function toast(msg) {
  const box = $('#toast');
  box.textContent = cleanError(msg);
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, 4500);
}

window.addEventListener('unhandledrejection', (e) => {
  toast(e.reason);
  console.error(e.reason);
});
window.addEventListener('error', (e) => toast(e.message));

// Hydrate static icons in index.html
document.querySelectorAll('[data-icon]').forEach((node) => {
  node.replaceChildren(makeIcon(node.dataset.icon, 15));
});
document.querySelectorAll('#presetGroup button').forEach((btn) => {
  btn.replaceChildren(makePreviewPresetSvg(btn.dataset.preset));
});

// ---------------- Persistent Local UI State ----------------
let appState = null;
let sameLevelOnly = localStorage.getItem('notes.categorySameLevelOnly') === '1';
const expandedMap = JSON.parse(localStorage.getItem('pw.expanded') || '{}'); // wsKey -> string[] ('root', catId, ...)
let searchQuery = '';

// Sidebar selection state
let selectedWorkspaceKey = null;
let selectedCategoryId = null;
const selectedItemIds = new Set();
const selectedCatIds = new Set();
let lastClickedRowKey = null;
let flatVisibleRows = []; // [{ key, wsKey, kind: 'item'|'cat', id, filePath?, isOriginalDoc? }]

// Drag-to-split board state
let activePreviewDrag = null; // { file, target }
let activeBoardResize = null; // { kind: 'cell'|'source', divider?, startPos, startWidth? }
let davWorking = false;
let davProgressNode = null;

function isDark() {
  return document.documentElement.classList.contains('dark');
}

function getExpandedSet(wsKey) {
  if (!expandedMap[wsKey]) expandedMap[wsKey] = ['__ws_root__'];
  return new Set(expandedMap[wsKey]);
}

function saveExpandedSet(wsKey, set) {
  expandedMap[wsKey] = [...set];
  localStorage.setItem('pw.expanded', JSON.stringify(expandedMap));
}

function toggleExpanded(wsKey, id) {
  const set = getExpandedSet(wsKey);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  saveExpandedSet(wsKey, set);
  renderSidebar();
}

function applyDisclosureCommand(cmd) {
  if (!cmd) return;
  const ws = appState?.workspaces?.find((w) => w.key === cmd.workspace);
  if (!ws) return;
  const set = getExpandedSet(ws.key);
  const applyOne = (id) => {
    if (cmd.expand) set.add(id);
    else set.delete(id);
  };
  if (!cmd.categoryID) {
    applyOne('__ws_root__');
    if (cmd.recursive) {
      for (const c of ws.categories) applyOne(c.id);
    }
  } else {
    const stack = [cmd.categoryID];
    while (stack.length) {
      const cid = stack.pop();
      applyOne(cid);
      if (cmd.recursive) {
        for (const c of ws.categories) {
          if (c.parentID === cid) stack.push(c.id);
        }
      }
    }
  }
  saveExpandedSet(ws.key, set);
}

// ---------------- Layout Bounds Synchronization with Electron Main ----------------
let layoutSyncRaf = 0;
function scheduleBoundsSync() {
  if (layoutSyncRaf) cancelAnimationFrame(layoutSyncRaf);
  layoutSyncRaf = requestAnimationFrame(() => {
    layoutSyncRaf = 0;
    syncBoundsNow();
  });
}

function syncBoundsNow() {
  const modalOpen = $('#modalDialog').open;
  const draggingPreview = Boolean(activePreviewDrag);
  const overlayHidden = modalOpen || draggingPreview;

  const boardEl = $('#boardArea');
  const bRect = boardEl.getBoundingClientRect();
  const boardRect = {
    x: Math.round(bRect.left),
    y: Math.round(bRect.top),
    width: Math.max(0, Math.round(bRect.width)),
    height: Math.max(0, Math.round(bRect.height)),
  };

  const pluginRects = {};
  const leftBody = $('#leftPluginBody');
  if (!$('#leftPluginPane').hidden) {
    const r = leftBody.getBoundingClientRect();
    pluginRects['notes.sidebar.left'] = {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.max(0, Math.round(r.width)),
      height: Math.max(0, Math.round(r.height)),
    };
  }
  const rightBody = $('#rightPluginBody');
  if (!$('#rightPluginPane').hidden) {
    const r = rightBody.getBoundingClientRect();
    pluginRects['notes.sidebar.right'] = {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.max(0, Math.round(r.width)),
      height: Math.max(0, Math.round(r.height)),
    };
  }

  api('syncLayout', { boardRect, pluginRects, overlayHidden }).catch(() => {});
}

// ---------------- Sidebar Sync Selection to Main ----------------
function pushSidebarSelectionToHost() {
  const wsKey = selectedWorkspaceKey || appState?.activeWorkspaceKey || null;
  const ws = appState?.workspaces?.find((w) => w.key === wsKey);
  const files = [];
  if (ws) {
    for (const item of ws.items) {
      if (selectedItemIds.has(item.id) && !item.missing) {
        files.push(item.filePath);
      }
    }
  }
  api('setSelectedSidebar', {
    workspaceKey: wsKey,
    categoryId: selectedCategoryId,
    files,
  }).catch(() => {});
}

// ---------------- Render Top Lock Toggle ----------------
function renderLockButton() {
  const btn = $('#lockLevelBtn');
  btn.classList.toggle('active', sameLevelOnly);
  $('#lockLevelIcon').replaceChildren(makeIcon(sameLevelOnly ? 'lock' : 'lock-open', 13));
}
renderLockButton();

$('#lockLevelBtn').onclick = () => {
  sameLevelOnly = !sameLevelOnly;
  localStorage.setItem('notes.categorySameLevelOnly', sameLevelOnly ? '1' : '0');
  renderLockButton();
};

// ---------------- Render Left File Sidebar ----------------
function renderSidebar() {
  if (!appState) return;
  const workspaces = appState.workspaces || [];
  const activeWs = workspaces.find((w) => w.key === appState.activeWorkspaceKey) || workspaces[0];
  if (!selectedWorkspaceKey || !workspaces.some((w) => w.key === selectedWorkspaceKey)) {
    selectedWorkspaceKey = activeWs?.key || null;
  }

  $('#wsMenuLabel').textContent = workspaces.length === 1 && !activeWs?.isLocal ? activeWs.name : '工作目录';
  $('#wsMenuBtn').title = activeWs?.root || '添加或管理工作目录';
  $('#newMdBtn').disabled = Boolean(activeWs?.isLocal);

  const treeEl = $('#tree');
  treeEl.replaceChildren();
  flatVisibleRows = [];

  const q = searchQuery.trim().toLowerCase();
  const activeDocFile = appState.editor?.activeFile ? appState.editor.activeFile.toLowerCase() : null;

  for (const ws of workspaces) {
    const exp = getExpandedSet(ws.key);
    const isWsExpanded = q ? true : exp.has('__ws_root__');

    // Workspace header row (shown when multiple workspaces or real workspace)
    if (workspaces.length > 1 || !ws.isLocal) {
      const wsRow = document.createElement('div');
      wsRow.className = 'tree-row ws-root' + (ws.key === appState.activeWorkspaceKey ? ' focused-ws' : '');
      wsRow.style.paddingLeft = '6px';
      wsRow.title = ws.root || ws.name;

      const disc = document.createElement('span');
      disc.className = 'tree-disclosure';
      disc.appendChild(makeIcon(isWsExpanded ? 'chevron-down' : 'chevron-right', 13));
      disc.onclick = (e) => {
        e.stopPropagation();
        toggleExpanded(ws.key, '__ws_root__');
      };

      const folderIcon = document.createElement('span');
      folderIcon.className = 'tree-icon';
      folderIcon.style.color = 'var(--accent)';
      folderIcon.appendChild(makeIcon('folder', 15));

      const lbl = document.createElement('span');
      lbl.className = 'tree-label';
      lbl.textContent = ws.name;

      wsRow.append(disc, folderIcon, lbl);
      if (ws.key === appState.activeWorkspaceKey && workspaces.length > 1) {
        const dot = document.createElement('span');
        dot.className = 'ws-dot';
        dot.title = '当前新建和导入位置';
        wsRow.appendChild(dot);
      }

      const moreBtn = document.createElement('button');
      moreBtn.className = 'tree-more';
      moreBtn.appendChild(makeIcon('ellipsis', 14));
      moreBtn.onclick = (e) => {
        e.stopPropagation();
        api('focusWorkspace', { key: ws.key });
        api('popupMenu', { kind: 'workspaceMenu', payload: { workspaceKey: ws.key } });
      };
      wsRow.appendChild(moreBtn);

      wsRow.onclick = () => {
        selectedWorkspaceKey = ws.key;
        selectedCategoryId = null;
        selectedItemIds.clear();
        selectedCatIds.clear();
        api('focusWorkspace', { key: ws.key });
        renderSidebar();
      };
      wsRow.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        api('focusWorkspace', { key: ws.key });
        api('popupMenu', { kind: 'treeContextMenu', payload: { workspaceKey: ws.key } });
      };
      setupRootDropTarget(wsRow, ws);
      treeEl.appendChild(wsRow);
    }

    if (!isWsExpanded) continue;

    // Build category & item hierarchy
    const catsByParent = new Map();
    for (const c of ws.categories) {
      const p = c.parentID || null;
      if (!catsByParent.has(p)) catsByParent.set(p, []);
      catsByParent.get(p).push(c);
    }
    const itemsByCat = new Map();
    const catIdSet = new Set(ws.categories.map((c) => c.id));
    for (const item of ws.items) {
      const p = item.categoryID && catIdSet.has(item.categoryID) ? item.categoryID : null;
      if (!itemsByCat.has(p)) itemsByCat.set(p, []);
      itemsByCat.get(p).push(item);
    }

    const branchMatchesQuery = (catId) => {
      if (!q) return true;
      const cat = ws.categories.find((c) => c.id === catId);
      if (cat && cat.name.toLowerCase().includes(q)) return true;
      for (const it of itemsByCat.get(catId) || []) {
        if (it.name.toLowerCase().includes(q)) return true;
      }
      for (const sub of catsByParent.get(catId) || []) {
        if (branchMatchesQuery(sub.id)) return true;
      }
      return false;
    };

    const baseIndent = workspaces.length > 1 || !ws.isLocal ? 1 : 0;

    const appendItemRow = (item, depth) => {
      if (q && !item.name.toLowerCase().includes(q)) return;
      const rowKey = `${ws.key}:item:${item.id}`;
      const isSel = selectedWorkspaceKey === ws.key && selectedItemIds.has(item.id);
      const isAct = activeDocFile && item.filePath.toLowerCase() === activeDocFile;

      const row = document.createElement('div');
      row.className = 'tree-row' + (isSel ? ' selected' : isAct ? ' active-doc' : '');
      row.dataset.rowKey = rowKey;
      row.style.paddingLeft = `${8 + depth * 16 + 18}px`;
      row.title = item.isShortcut
        ? `原文件入口 · ${item.filePath}${item.missing ? '（原文件已移动或缺失）' : ''}`
        : item.filePath;

      const ic = document.createElement('span');
      const isHtml = /\.html?$/i.test(item.name);
      ic.className = 'tree-icon' + (item.isShortcut ? ' shortcut' : '');
      ic.appendChild(makeIcon(item.isShortcut ? 'link' : isHtml ? 'code-xml' : 'file-text', 15));

      const lbl = document.createElement('span');
      lbl.className = 'tree-label' + (item.missing ? ' missing' : '');
      lbl.textContent = item.name;

      const more = document.createElement('button');
      more.className = 'tree-more';
      more.appendChild(makeIcon('ellipsis', 14));
      const openCtx = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!selectedItemIds.has(item.id) || selectedWorkspaceKey !== ws.key) {
          selectedWorkspaceKey = ws.key;
          selectedItemIds.clear();
          selectedCatIds.clear();
          selectedItemIds.add(item.id);
          renderSidebar();
          pushSidebarSelectionToHost();
        }
        api('popupMenu', {
          kind: 'treeContextMenu',
          payload: {
            workspaceKey: ws.key,
            itemIds: [...selectedItemIds],
            categoryIds: [...selectedCatIds],
            singleItem: selectedItemIds.size === 1 && selectedCatIds.size === 0 ? item : null,
          },
        });
      };
      more.onclick = openCtx;
      row.oncontextmenu = openCtx;

      row.onclick = (e) => {
        handleTreeRowClick(e, rowKey, ws, 'item', item);
      };

      row.draggable = true;
      row.ondragstart = (e) => {
        if (!selectedItemIds.has(item.id) || selectedWorkspaceKey !== ws.key) {
          selectedWorkspaceKey = ws.key;
          selectedItemIds.clear();
          selectedCatIds.clear();
          selectedItemIds.add(item.id);
        }
        e.dataTransfer.setData(
          'application/pw-tree',
          JSON.stringify({
            wsKey: ws.key,
            itemIds: [...selectedItemIds],
            catIds: [...selectedCatIds],
          }),
        );
      };

      row.append(ic, lbl, more);
      treeEl.appendChild(row);
      flatVisibleRows.push({ key: rowKey, wsKey: ws.key, kind: 'item', id: item.id, item, el: row });
    };

    const renderBranch = (parentId, depth) => {
      for (const cat of catsByParent.get(parentId) || []) {
        if (!branchMatchesQuery(cat.id)) continue;
        const rowKey = `${ws.key}:cat:${cat.id}`;
        const isCatExpanded = q ? true : exp.has(cat.id);
        const hasChildren =
          (catsByParent.get(cat.id)?.length || 0) > 0 || (itemsByCat.get(cat.id)?.length || 0) > 0;
        const isSel =
          selectedWorkspaceKey === ws.key &&
          (selectedCatIds.has(cat.id) || (selectedCategoryId === cat.id && !selectedItemIds.size && !selectedCatIds.size));

        const row = document.createElement('div');
        row.className = 'tree-row' + (isSel ? ' selected' : '');
        row.dataset.rowKey = rowKey;
        row.style.paddingLeft = `${8 + depth * 16}px`;
        row.title = cat.name;

        const disc = document.createElement('span');
        disc.className = 'tree-disclosure';
        if (hasChildren) {
          disc.appendChild(makeIcon(isCatExpanded ? 'chevron-down' : 'chevron-right', 13));
          disc.onclick = (e) => {
            e.stopPropagation();
            toggleExpanded(ws.key, cat.id);
          };
        }

        const ic = document.createElement('span');
        ic.className = 'tree-icon';
        ic.style.color = resolveCategoryTint(cat.colorHex, isDark());
        ic.appendChild(makeIcon(cat.icon || 'folder', 15));

        const lbl = document.createElement('span');
        lbl.className = 'tree-label';
        lbl.textContent = cat.name;

        const more = document.createElement('button');
        more.className = 'tree-more';
        more.appendChild(makeIcon('ellipsis', 14));
        const openCatCtx = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (!selectedCatIds.has(cat.id) || selectedWorkspaceKey !== ws.key) {
            selectedWorkspaceKey = ws.key;
            selectedCategoryId = cat.id;
            selectedItemIds.clear();
            selectedCatIds.clear();
            selectedCatIds.add(cat.id);
            renderSidebar();
            pushSidebarSelectionToHost();
          }
          api('popupMenu', {
            kind: 'treeContextMenu',
            payload: {
              workspaceKey: ws.key,
              itemIds: [...selectedItemIds],
              categoryIds: [...selectedCatIds],
              singleCategory: selectedCatIds.size === 1 && selectedItemIds.size === 0 ? cat : null,
            },
          });
        };
        more.onclick = openCatCtx;
        row.oncontextmenu = openCatCtx;

        row.onclick = (e) => {
          handleTreeRowClick(e, rowKey, ws, 'cat', cat);
        };

        row.draggable = true;
        row.ondragstart = (e) => {
          selectedWorkspaceKey = ws.key;
          if (!selectedCatIds.has(cat.id)) {
            selectedItemIds.clear();
            selectedCatIds.clear();
            selectedCatIds.add(cat.id);
          }
          e.dataTransfer.setData(
            'application/pw-tree',
            JSON.stringify({
              wsKey: ws.key,
              itemIds: [...selectedItemIds],
              catIds: [...selectedCatIds],
              primaryCatId: cat.id,
              parentID: cat.parentID || null,
            }),
          );
        };

        setupCategoryDropTarget(row, ws, cat, catsByParent.get(parentId) || []);

        row.append(disc, ic, lbl, more);
        treeEl.appendChild(row);
        flatVisibleRows.push({ key: rowKey, wsKey: ws.key, kind: 'cat', id: cat.id, cat, el: row });

        if (isCatExpanded) {
          renderBranch(cat.id, depth + 1);
          for (const item of itemsByCat.get(cat.id) || []) {
            appendItemRow(item, depth + 1);
          }
        }
      }
    };

    renderBranch(null, baseIndent);
    for (const item of itemsByCat.get(null) || []) {
      appendItemRow(item, baseIndent);
    }
  }
}

function handleTreeRowClick(e, rowKey, ws, kind, entity) {
  if (selectedWorkspaceKey !== ws.key) {
    selectedWorkspaceKey = ws.key;
    selectedItemIds.clear();
    selectedCatIds.clear();
    api('focusWorkspace', { key: ws.key });
  }

  if (e.shiftKey && lastClickedRowKey) {
    const a = flatVisibleRows.findIndex((r) => r.key === lastClickedRowKey && r.wsKey === ws.key);
    const b = flatVisibleRows.findIndex((r) => r.key === rowKey && r.wsKey === ws.key);
    if (a >= 0 && b >= 0) {
      const [lo, hi] = a < b ? [a, b] : [b, a];
      if (!e.ctrlKey && !e.metaKey) {
        selectedItemIds.clear();
        selectedCatIds.clear();
      }
      for (let i = lo; i <= hi; i++) {
        const r = flatVisibleRows[i];
        if (r.wsKey !== ws.key) continue;
        if (r.kind === 'item') selectedItemIds.add(r.id);
        else selectedCatIds.add(r.id);
      }
      renderSidebar();
      pushSidebarSelectionToHost();
      return;
    }
  }

  if (e.ctrlKey || e.metaKey) {
    const targetSet = kind === 'item' ? selectedItemIds : selectedCatIds;
    if (targetSet.has(entity.id)) targetSet.delete(entity.id);
    else targetSet.add(entity.id);
    lastClickedRowKey = rowKey;
    if (kind === 'cat') selectedCategoryId = entity.id;
    renderSidebar();
    pushSidebarSelectionToHost();
    return;
  }

  // Normal single click
  lastClickedRowKey = rowKey;
  selectedItemIds.clear();
  selectedCatIds.clear();
  if (kind === 'cat') {
    selectedCategoryId = entity.id;
    selectedCatIds.add(entity.id);
    toggleExpanded(ws.key, entity.id);
    pushSidebarSelectionToHost();
  } else {
    selectedItemIds.add(entity.id);
    selectedCategoryId = entity.categoryID || null;
    renderSidebar();
    pushSidebarSelectionToHost();
    api('openDoc', { file: entity.filePath }).catch(toast);
  }
}

function clearDropClasses(el) {
  el.classList.remove('drop-into', 'drop-before', 'drop-after');
}

function setupRootDropTarget(rowEl, ws) {
  rowEl.ondragover = (e) => {
    e.preventDefault();
    rowEl.classList.add('drop-into');
  };
  rowEl.ondragleave = () => clearDropClasses(rowEl);
  rowEl.ondrop = async (e) => {
    e.preventDefault();
    clearDropClasses(rowEl);
    const raw = e.dataTransfer.getData('application/pw-tree');
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data.wsKey !== ws.key) return;
    try {
      if (data.itemIds?.length) {
        await api('moveItems', { workspaceKey: ws.key, itemIds: data.itemIds, targetCategoryId: null });
      } else if (data.primaryCatId && !sameLevelOnly) {
        await api('moveCategory', { workspaceKey: ws.key, categoryId: data.primaryCatId, targetParentId: null });
      }
    } catch (err) {
      toast(err);
    }
  };
}

function setupCategoryDropTarget(rowEl, ws, cat, siblings) {
  const computeZone = (e) => {
    const r = rowEl.getBoundingClientRect();
    const ratio = (e.clientY - r.top) / Math.max(1, r.height);
    if (sameLevelOnly) {
      return ratio < 0.5 ? 'before' : 'after';
    }
    if (ratio < 0.25) return 'before';
    if (ratio > 0.75) return 'after';
    return 'into';
  };

  rowEl.ondragover = (e) => {
    e.preventDefault();
    clearDropClasses(rowEl);
    const zone = computeZone(e);
    rowEl.classList.add(zone === 'into' ? 'drop-into' : zone === 'before' ? 'drop-before' : 'drop-after');
  };
  rowEl.ondragleave = () => clearDropClasses(rowEl);
  rowEl.ondrop = async (e) => {
    e.preventDefault();
    const zone = computeZone(e);
    clearDropClasses(rowEl);
    const raw = e.dataTransfer.getData('application/pw-tree');
    if (!raw) return;
    const data = JSON.parse(raw);
    if (data.wsKey !== ws.key) return;
    try {
      if (data.itemIds?.length && !data.primaryCatId) {
        await api('moveItems', { workspaceKey: ws.key, itemIds: data.itemIds, targetCategoryId: cat.id });
        return;
      }
      if (data.primaryCatId) {
        if (data.primaryCatId === cat.id) return;
        if (zone === 'into' && !sameLevelOnly) {
          await api('moveCategory', {
            workspaceKey: ws.key,
            categoryId: data.primaryCatId,
            targetParentId: cat.id,
          });
          const exp = getExpandedSet(ws.key);
          exp.add(cat.id);
          saveExpandedSet(ws.key, exp);
        } else {
          // Reorder within same parent (or move to sibling's parent first if unlocked)
          const targetParent = cat.parentID || null;
          if ((data.parentID || null) !== targetParent) {
            if (sameLevelOnly) return;
            await api('moveCategory', {
              workspaceKey: ws.key,
              categoryId: data.primaryCatId,
              targetParentId: targetParent,
            });
          }
          const idx = siblings.findIndex((s) => s.id === cat.id);
          const beforeId = zone === 'before' ? cat.id : siblings[idx + 1]?.id || null;
          await api('reorderCategory', {
            workspaceKey: ws.key,
            categoryId: data.primaryCatId,
            beforeId,
          });
        }
      }
    } catch (err) {
      toast(err);
    }
  };
}

// Marquee rubber-band selection in sidebar tree viewport (NotesMarqueeSelection)
(() => {
  const viewport = $('#treeViewport');
  const box = $('#marquee');
  let start = null;

  viewport.addEventListener('contextmenu', (e) => {
    if (e.target === viewport || e.target === $('#tree')) {
      e.preventDefault();
      api('popupMenu', {
        kind: 'treeContextMenu',
        payload: { workspaceKey: selectedWorkspaceKey || appState?.activeWorkspaceKey },
      });
    }
  });

  viewport.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('.tree-row')) return;
    start = {
      x: e.clientX - viewport.getBoundingClientRect().left + viewport.scrollLeft,
      y: e.clientY - viewport.getBoundingClientRect().top + viewport.scrollTop,
    };
    if (!e.ctrlKey && !e.shiftKey) {
      selectedItemIds.clear();
      selectedCatIds.clear();
      selectedCategoryId = null;
      renderSidebar();
      pushSidebarSelectionToHost();
    }
    viewport.setPointerCapture(e.pointerId);
  });

  viewport.addEventListener('pointermove', (e) => {
    if (!start) return;
    const vr = viewport.getBoundingClientRect();
    const curX = e.clientX - vr.left + viewport.scrollLeft;
    const curY = e.clientY - vr.top + viewport.scrollTop;
    const left = Math.min(start.x, curX);
    const top = Math.min(start.y, curY);
    const width = Math.abs(curX - start.x);
    const height = Math.abs(curY - start.y);
    if (width < 4 && height < 4) return;

    box.hidden = false;
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;

    const wsKey = selectedWorkspaceKey || appState?.activeWorkspaceKey;
    selectedItemIds.clear();
    selectedCatIds.clear();
    for (const r of flatVisibleRows) {
      if (r.wsKey !== wsKey) continue;
      const rr = r.el.getBoundingClientRect();
      const rowTop = rr.top - vr.top + viewport.scrollTop;
      const rowBottom = rowTop + rr.height;
      const rowLeft = rr.left - vr.left + viewport.scrollLeft;
      const rowRight = rowLeft + rr.width;
      if (rowRight >= left && rowLeft <= left + width && rowBottom >= top && rowTop <= top + height) {
        if (r.kind === 'item') selectedItemIds.add(r.id);
        else selectedCatIds.add(r.id);
      }
    }
    for (const r of flatVisibleRows) {
      const sel =
        r.wsKey === wsKey && (r.kind === 'item' ? selectedItemIds.has(r.id) : selectedCatIds.has(r.id));
      r.el.classList.toggle('selected', sel);
    }
  });

  const finishMarquee = () => {
    if (!start) return;
    start = null;
    if (!box.hidden) {
      box.hidden = true;
      pushSidebarSelectionToHost();
    }
  };
  viewport.addEventListener('pointerup', finishMarquee);
  viewport.addEventListener('lostpointercapture', finishMarquee);
})();

// ---------------- Render Top Toolbar & Scrollable Tab Strip ----------------
function updateTabArrows() {
  const strip = $('#tabStrip');
  const overflows = strip.scrollWidth > strip.clientWidth + 2;
  $('#tabLeftBtn').hidden = !overflows;
  $('#tabRightBtn').hidden = !overflows;
  if (overflows) {
    $('#tabLeftBtn').disabled = strip.scrollLeft <= 1;
    $('#tabRightBtn').disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
  }
}

$('#tabStrip').addEventListener('scroll', updateTabArrows);
$('#tabLeftBtn').onclick = () => $('#tabStrip').scrollBy({ left: -180, behavior: 'smooth' });
$('#tabRightBtn').onclick = () => $('#tabStrip').scrollBy({ left: 180, behavior: 'smooth' });

function renderToolbar() {
  const ed = appState?.editor;
  const tabs = ed?.tabs || [];
  const activeTab = tabs.find((t) => t.file.toLowerCase() === (ed?.activeFile || '').toLowerCase()) || null;
  const agentOpen = appState?.plugins?.activeSlots?.['notes.sidebar.left'] === 'notes-agent';

  const strip = $('#tabStrip');
  strip.replaceChildren();

  for (const tab of tabs) {
    const isActive = activeTab && tab.file.toLowerCase() === activeTab.file.toLowerCase();
    const node = document.createElement('div');
    node.className = 'doc-tab' + (isActive ? ' active' : '');
    node.title = tab.file + (tab.supportsPreview && agentOpen ? '\nCtrl 点击加入当前 AI 对话' : '');

    const ic = document.createElement('span');
    ic.className = 'doc-tab-icon';
    ic.appendChild(makeIcon(tab.html ? 'code-xml' : 'file-text', 14));

    const title = document.createElement('span');
    title.className = 'doc-tab-title';
    title.textContent = (tab.dirty ? '• ' : '') + tab.name;

    const closeBtn = document.createElement('button');
    closeBtn.className = 'doc-tab-close';
    closeBtn.title = `关闭标签 ${tab.name}`;
    closeBtn.appendChild(makeIcon('x', 12));
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      api('closeTab', { file: tab.file }).catch(toast);
    };

    node.onclick = (e) => {
      if ((e.ctrlKey || e.metaKey) && tab.supportsPreview && agentOpen) {
        api('referenceTab', { docId: tab.id }).catch(toast);
        return;
      }
      api('openDoc', { file: tab.file }).catch(toast);
    };

    node.oncontextmenu = (e) => {
      e.preventDefault();
      api('popupMenu', { kind: 'tabContextMenu', payload: { file: tab.file } });
    };

    if (tab.supportsPreview) {
      attachPreviewDragSource(node, tab.file);
    }

    node.append(ic, title, closeBtn);
    strip.appendChild(node);
    if (isActive) {
      requestAnimationFrame(() => node.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    }
  }
  requestAnimationFrame(updateTabArrows);

  // Preview Layout presets (4 buttons + '+')
  const anySupportsPreview = tabs.some((t) => t.supportsPreview);
  $('#previewLayoutTools').hidden = !anySupportsPreview;
  if (anySupportsPreview) {
    document.querySelectorAll('#presetGroup button').forEach((btn) => {
      const p = btn.dataset.preset;
      const selected = Boolean(ed?.showsPreviews && ed?.preset === p);
      btn.classList.toggle('active', selected);
      btn.onclick = () => {
        api('arrange', { preset: selected ? 'single' : p }).catch(toast);
      };
    });
  }

  // Segmented 预览|源码 picker + 编辑模式 toggle
  const showModeTools = Boolean(activeTab?.supportsPreview);
  $('#modeTools').hidden = !showModeTools;
  if (showModeTools) {
    document.querySelectorAll('#viewModePicker button').forEach((btn) => {
      const wantSource = btn.dataset.source === '1';
      btn.classList.toggle('active', Boolean(ed.editingSource) === wantSource && !ed.editMode);
      btn.disabled = Boolean(ed.editMode);
      btn.title = ed.editMode ? '退出编辑模式后可切换预览和源码' : '切换预览或源码';
      btn.onclick = () => {
        api('showSource', { source: wantSource }).catch(toast);
      };
    });

    const editBtn = $('#editModeBtn');
    editBtn.classList.toggle('selected', Boolean(ed.editMode));
    $('#editModeIcon').replaceChildren(makeIcon(ed.editMode ? 'check' : 'pencil-line', 13));
    $('#editModeLabel').textContent = ed.editMode ? '退出编辑' : '编辑模式';
    editBtn.title = ed.editMode ? '收起源码，保留预览布局' : '在预览右侧显示当前文档的源码';
  }

  // HTML vs Markdown right tools
  const isHtmlActive = Boolean(activeTab?.html);
  $('#htmlTools').hidden = !isHtmlActive;
  $('#mdTools').hidden = isHtmlActive;
  if (isHtmlActive) {
    const dirty = Boolean(ed?.dirty);
    $('#saveHtmlBtn').classList.toggle('selected', dirty);
    $('#saveHtmlLabel').textContent = dirty ? '保存' : '已保存';
  } else {
    $('#extMarketBtn').classList.toggle('selected', Boolean(ed?.extensionManagerVisible));
    $('#extMarketBtn').title = ed?.extensionManagerVisible ? '显示扩展市场窗口' : '打开 Yank Note 扩展市场';
  }
}

// ---------------- Render 34px Plugin Rail & Left/Right Plugin Panels ----------------
function renderPluginIcon(plugin) {
  const url = isDark() ? plugin.darkIconDataUrl || plugin.iconDataUrl : plugin.iconDataUrl;
  if (url) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = plugin.name;
    return img;
  }
  const fallback =
    plugin.id === 'notes-agent'
      ? 'sparkles'
      : plugin.id === 'notes-scripts'
        ? 'terminal'
        : plugin.icon || 'puzzle';
  return makeIcon(fallback, 16);
}

function renderPlugins() {
  const pState = appState?.plugins;
  if (!pState) return;
  const listEl = $('#pluginRailList');
  listEl.replaceChildren();

  for (const plugin of pState.plugins || []) {
    const selected = pState.activeSlots?.[plugin.slot] === plugin.id;
    const btn = document.createElement('button');
    btn.className = 'rail-btn' + (selected ? ' selected' : '');
    btn.title = plugin.name;
    btn.appendChild(renderPluginIcon(plugin));
    btn.onclick = () => api('togglePlugin', { id: plugin.id }).catch(toast);
    btn.oncontextmenu = (e) => {
      e.preventDefault();
      api('popupMenu', { kind: 'pluginIconMenu', payload: { id: plugin.id } });
    };
    listEl.appendChild(btn);
  }

  const setupSlot = (slotKey, prefix) => {
    const activeId = pState.activeSlots?.[slotKey];
    const plugin = activeId ? pState.plugins.find((p) => p.id === activeId) : null;
    const pane = $(`#${prefix}PluginPane`);
    const splitter = $(`#${prefix}PluginSplitter`);

    if (!plugin) {
      pane.hidden = true;
      splitter.hidden = true;
      return;
    }
    const wasHidden = pane.hidden;
    pane.hidden = false;
    splitter.hidden = false;
    if (wasHidden && plugin.preferredWidth) {
      const cssVar = prefix === 'left' ? '--left-plugin-w' : '--right-plugin-w';
      if (!document.documentElement.style.getPropertyValue(cssVar)) {
        pane.style.width = `var(${cssVar}, ${Math.round(plugin.preferredWidth)}px)`;
      }
    }

    const iconWrap = $(`#${prefix}PluginIcon`);
    iconWrap.replaceChildren(renderPluginIcon(plugin));
    $(`#${prefix}PluginTitle`).textContent = plugin.name;

    $(`#${prefix}PluginReload`).onclick = () => api('reloadPlugin', { id: plugin.id }).catch(toast);
    $(`#${prefix}PluginReveal`).onclick = () =>
      api('revealPath', { targetPath: plugin.directory, selectFile: true }).catch(toast);
    $(`#${prefix}PluginClose`).onclick = () => api('hidePlugin', { id: plugin.id }).catch(toast);

    const openedInfo = pState.opened?.find((o) => o.id === plugin.id);
    const body = $(`#${prefix}PluginBody`);
    body.replaceChildren();
    if (openedInfo?.error) {
      const box = document.createElement('div');
      box.className = 'plugin-error-box';
      const title = document.createElement('strong');
      title.textContent = '插件加载失败';
      const pre = document.createElement('pre');
      pre.textContent = openedInfo.error;
      const retry = document.createElement('button');
      retry.className = 'btn';
      retry.textContent = '重试';
      retry.onclick = () => api('reloadPlugin', { id: plugin.id }).catch(toast);
      box.append(title, pre, retry);
      body.appendChild(box);
    } else if (openedInfo?.loading) {
      body.textContent = '正在启动插件…';
    }
  };

  setupSlot('notes.sidebar.left', 'left');
  setupSlot('notes.sidebar.right', 'right');
}

// ---------------- Render PreviewBoard Canvas, Cards, Dividers & Drag-to-Split ----------------
let currentFrames = null;

function renderBoard() {
  const ed = appState?.editor;
  const tabs = ed?.tabs || [];
  const hasTabs = tabs.length > 0;
  $('#emptyState').hidden = hasTabs;
  $('#previewBoard').hidden = !hasTabs;

  if (!hasTabs) {
    currentFrames = null;
    return;
  }

  const boardEl = $('#previewBoard');
  boardEl.replaceChildren();
  if (!ed.showsPreviews) {
    currentFrames = null;
    return;
  }

  const rect = $('#boardArea').getBoundingClientRect();
  const layout = new DocumentPreviewLayout(ed.layout);
  const frames = layout.computeFrames(
    rect.width,
    rect.height,
    Boolean(ed.showsPreviews && ed.editMode),
    ed.sourceWidth,
  );
  currentFrames = frames;

  const activeLower = (ed.activeFile || '').toLowerCase();

  // Render preview cells
  for (const cell of frames.board.cells) {
    const file = cell.slot.file;
    const isActive = Boolean(file && file.toLowerCase() === activeLower);
    const card = document.createElement('div');
    card.className = 'preview-card' + (isActive ? ' active' : '');
    card.style.left = `${cell.frame.x}px`;
    card.style.top = `${cell.frame.y}px`;
    card.style.width = `${cell.frame.width}px`;
    card.style.height = `${cell.frame.height}px`;

    const header = document.createElement('div');
    header.className = 'preview-card-header';

    if (file) {
      const fileName = file.split(/[\\/]/).pop();
      const isHtml = /\.html?$/i.test(fileName);

      const grip = document.createElement('span');
      grip.className = 'preview-grip';
      grip.appendChild(makeGripSvg());

      const ic = document.createElement('span');
      ic.className = 'preview-card-icon';
      ic.appendChild(makeIcon(isHtml ? 'code-xml' : 'file-text', 14));

      const title = document.createElement('span');
      title.className = 'preview-card-title';
      title.textContent = fileName;

      header.title = `${file}\n拖动标题与其他窗口交换位置`;
      header.append(grip, ic, title);

      if (isActive && cell.frame.width > 230) {
        const badge = document.createElement('span');
        badge.className = 'preview-card-badge';
        badge.textContent = ed.editMode ? '正在编辑' : '当前阅读';
        header.appendChild(badge);
      }

      header.onclick = (e) => {
        if (e.target.closest('button')) return;
        api('activatePreview', { file }).catch(toast);
      };
      attachPreviewDragSource(header, file);
    } else {
      const title = document.createElement('span');
      title.className = 'preview-card-title';
      title.style.color = 'var(--muted)';
      title.textContent = '空白预览';
      header.appendChild(title);
    }

    if (file || frames.board.cells.length > 1) {
      const closeBtn = document.createElement('button');
      closeBtn.className = 'preview-card-close';
      closeBtn.title = '关闭预览，保留顶部标签';
      closeBtn.appendChild(makeIcon('x', 12));
      closeBtn.onclick = (e) => {
        e.stopPropagation();
        api('closePreview', { slot: cell.id }).catch(toast);
      };
      header.appendChild(closeBtn);
    }

    card.appendChild(header);

    if (!file) {
      const emptySlot = document.createElement('div');
      emptySlot.className = 'preview-empty-slot';
      emptySlot.appendChild(makeIcon('panel-left', 24));
      const tip = document.createElement('span');
      tip.textContent = '拖入标签或选择文档';
      const addBtn = document.createElement('button');
      addBtn.className = 'btn';
      addBtn.textContent = '增加预览';
      addBtn.onclick = () => api('popupMenu', { kind: 'addPreviewMenu', payload: { slot: cell.id } });
      emptySlot.append(tip, addBtn);
      card.appendChild(emptySlot);
    }

    boardEl.appendChild(card);
  }

  // Render inter-cell split handles
  for (const div of frames.board.dividers) {
    const handle = document.createElement('div');
    handle.className = 'board-divider ' + div.axis;
    handle.style.left = `${div.frame.x}px`;
    handle.style.top = `${div.frame.y}px`;
    handle.style.width = `${div.frame.width}px`;
    handle.style.height = `${div.frame.height}px`;
    handle.title = '拖动调整大小，双击恢复默认比例';

    const pill = document.createElement('div');
    pill.className = 'board-divider-pill';
    handle.appendChild(pill);

    handle.onpointerdown = (e) => {
      if (e.button !== 0) return;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('dragging');
      const snapshot = { ...div };
      const startCoord = div.axis === 'horizontal' ? e.clientX : e.clientY;
      handle.onpointermove = (m) => {
        const delta = (div.axis === 'horizontal' ? m.clientX : m.clientY) - startCoord;
        api('resizeDivider', { divider: snapshot, delta }).catch(() => {});
      };
      handle.onlostpointercapture = () => {
        handle.onpointermove = null;
        handle.classList.remove('dragging');
      };
    };

    handle.ondblclick = () => {
      api('resetDivider', { nodeId: div.nodeId }).catch(toast);
    };

    boardEl.appendChild(handle);
  }

  // Render Source Column Header & left resize handle when in editMode
  if (frames.source && ed.activeFile) {
    const activeTab = tabs.find((t) => t.file.toLowerCase() === activeLower);
    const srcHeader = document.createElement('div');
    srcHeader.className = 'source-pane-header';
    srcHeader.style.left = `${frames.source.x}px`;
    srcHeader.style.top = '0px';
    srcHeader.style.width = `${frames.source.width}px`;
    srcHeader.title = ed.activeFile;

    const tag = document.createElement('span');
    tag.className = 'source-pane-tag';
    tag.textContent = '源码';

    const name = document.createElement('span');
    name.className = 'source-pane-name';
    name.textContent = activeTab?.name || ed.activeFile.split(/[\\/]/).pop();

    srcHeader.append(tag, name);
    if (activeTab?.html) {
      const status = document.createElement('span');
      status.className = 'source-pane-status';
      status.textContent = ed.dirty ? '未保存' : '已保存';
      srcHeader.appendChild(status);
    }
    boardEl.appendChild(srcHeader);

    const srcHandle = document.createElement('div');
    srcHandle.className = 'board-divider horizontal';
    srcHandle.style.left = `${frames.source.x - 5}px`;
    srcHandle.style.top = '0px';
    srcHandle.style.width = '10px';
    srcHandle.style.height = `${frames.source.height}px`;
    srcHandle.title = '拖动调整源码宽度，双击恢复默认比例';
    const pill = document.createElement('div');
    pill.className = 'board-divider-pill';
    srcHandle.appendChild(pill);

    srcHandle.onpointerdown = (e) => {
      if (e.button !== 0) return;
      srcHandle.setPointerCapture(e.pointerId);
      srcHandle.classList.add('dragging');
      const startX = e.clientX;
      const startW = frames.source.width;
      srcHandle.onpointermove = (m) => {
        const nextW = Math.max(210, startW - (m.clientX - startX));
        api('setSourceWidth', { width: nextW }).catch(() => {});
      };
      srcHandle.onlostpointercapture = () => {
        srcHandle.onpointermove = null;
        srcHandle.classList.remove('dragging');
      };
    };
    srcHandle.ondblclick = () => api('setSourceWidth', { width: null }).catch(toast);
    boardEl.appendChild(srcHandle);
  }
}

// Pointer-based PreviewDrag (exact port of PreviewDrag in PreviewBoard.swift)
function attachPreviewDragSource(element, filePath) {
  element.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;

    const onMove = (m) => {
      if (!started) {
        if (Math.hypot(m.clientX - startX, m.clientY - startY) < 6) return;
        started = true;
        activePreviewDrag = { file: filePath, target: null };
        syncBoundsNow(); // Hide child WebContentsViews so drop overlay floats smoothly over board!
      }
      const boardRect = $('#boardArea').getBoundingClientRect();
      const pt = { x: m.clientX - boardRect.left, y: m.clientY - boardRect.top };
      const cells = currentFrames?.board?.cells || [];
      const dest = hitTestDropDestination(filePath, pt, cells);
      activePreviewDrag.target = dest;
      const overlay = $('#dropOverlay');
      if (dest) {
        overlay.hidden = false;
        overlay.style.left = `${dest.rect.x}px`;
        overlay.style.top = `${dest.rect.y}px`;
        overlay.style.width = `${dest.rect.width}px`;
        overlay.style.height = `${dest.rect.height}px`;
        $('#dropOverlayLabel').textContent = dest.label;
      } else {
        overlay.hidden = true;
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (!started) return;
      const dropTarget = activePreviewDrag?.target;
      activePreviewDrag = null;
      $('#dropOverlay').hidden = true;
      syncBoundsNow();
      if (dropTarget) {
        api('showPreview', {
          file: dropTarget.file,
          slot: dropTarget.slot,
          edge: dropTarget.edge,
        }).catch(toast);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });
}

// Handle transparent gap mouse passthrough from split-mode active WebContentsView
window.pw.onPassthrough((payload) => {
  if (!currentFrames || !payload) return;
  const { type, x, y } = payload;

  if (type === 'mousemove' && activeBoardResize) {
    if (activeBoardResize.kind === 'source') {
      const nextW = Math.max(210, activeBoardResize.startW - (x - activeBoardResize.startX));
      api('setSourceWidth', { width: nextW }).catch(() => {});
    } else if (activeBoardResize.kind === 'cell') {
      const coord = activeBoardResize.divider.axis === 'horizontal' ? x : y;
      api('resizeDivider', {
        divider: activeBoardResize.divider,
        delta: coord - activeBoardResize.startCoord,
      }).catch(() => {});
    }
    return;
  }

  if (type === 'mouseup') {
    activeBoardResize = null;
    return;
  }

  // Hit test source left handle
  if (currentFrames.source && Math.abs(x - currentFrames.source.x) <= 6) {
    if (type === 'dblclick') {
      api('setSourceWidth', { width: null }).catch(toast);
    } else if (type === 'mousedown') {
      activeBoardResize = { kind: 'source', startX: x, startW: currentFrames.source.width };
    }
    return;
  }

  // Hit test inter-cell dividers
  const hitDiv = currentFrames.board.dividers.find(
    (d) =>
      x >= d.frame.x - 2 &&
      x <= d.frame.x + d.frame.width + 2 &&
      y >= d.frame.y - 2 &&
      y <= d.frame.y + d.frame.height + 2,
  );
  if (hitDiv) {
    if (type === 'dblclick') {
      api('resetDivider', { nodeId: hitDiv.nodeId }).catch(toast);
    } else if (type === 'mousedown') {
      activeBoardResize = {
        kind: 'cell',
        divider: { ...hitDiv },
        startCoord: hitDiv.axis === 'horizontal' ? x : y,
      };
    }
    return;
  }

  // Hit test preview card headers (close '×' button or click-to-activate)
  if (type === 'mousedown') {
    const hitCell = currentFrames.board.cells.find(
      (c) =>
        x >= c.frame.x &&
        x <= c.frame.x + c.frame.width &&
        y >= c.frame.y &&
        y <= c.frame.y + 35,
    );
    if (hitCell) {
      const isCloseHit = x >= hitCell.frame.x + hitCell.frame.width - 30;
      if (isCloseHit && (hitCell.slot.file || currentFrames.board.cells.length > 1)) {
        api('closePreview', { slot: hitCell.id }).catch(toast);
      } else if (hitCell.slot.file) {
        api('activatePreview', { file: hitCell.slot.file }).catch(toast);
      }
    }
  }
});

// ---------------- Outer Shell Splitters (Sidebar, Left Plugin, Right Plugin) ----------------
function bindShellSplitter(splitterEl, cssVar, getPaneEl, direction, minW, getMaxW) {
  splitterEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    splitterEl.setPointerCapture(e.pointerId);
    splitterEl.classList.add('dragging');
    const startX = e.clientX;
    const startW = getPaneEl().getBoundingClientRect().width;
    splitterEl.onpointermove = (m) => {
      const next = Math.max(minW, Math.min(getMaxW(), startW + direction * (m.clientX - startX)));
      document.documentElement.style.setProperty(cssVar, `${Math.round(next)}px`);
      scheduleBoundsSync();
    };
    splitterEl.onlostpointercapture = () => {
      splitterEl.onpointermove = null;
      splitterEl.classList.remove('dragging');
    };
  });
  splitterEl.addEventListener('dblclick', () => {
    document.documentElement.style.removeProperty(cssVar);
    scheduleBoundsSync();
  });
}

bindShellSplitter($('#sidebarSplitter'), '--sidebar-w', () => $('#sidebar'), 1, 220, () => 360);
// Mac 3.4.2: Notes Agent width can expand freely up to filling remaining workspace!
bindShellSplitter(
  $('#leftPluginSplitter'),
  '--left-plugin-w',
  () => $('#leftPluginPane'),
  1,
  260,
  () => {
    const shellW = $('#workspaceShell').getBoundingClientRect().width - 35;
    const rightW = $('#rightPluginPane').hidden ? 0 : $('#rightPluginPane').getBoundingClientRect().width;
    return Math.max(300, shellW - rightW);
  },
);
bindShellSplitter(
  $('#rightPluginSplitter'),
  '--right-plugin-w',
  () => $('#rightPluginPane'),
  -1,
  195,
  () => 640,
);

// ---------------- Modals: CategoryEditor, Text Prompt & WebDAV ----------------
const dialogEl = $('#modalDialog');

function openModal(widthPx = 490) {
  if (dialogEl.open) dialogEl.close();
  dialogEl.replaceChildren();
  dialogEl.style.width = `${widthPx}px`;
  dialogEl.showModal();
  syncBoundsNow();
  return dialogEl;
}

dialogEl.addEventListener('close', () => {
  scheduleBoundsSync();
});

function promptTextModal({ title, defaultValue = '', hint = '', confirmLabel = '确定' }) {
  return new Promise((resolve) => {
    const d = openModal(420);
    const h = document.createElement('h2');
    h.className = 'modal-title';
    h.textContent = title;
    d.appendChild(h);

    if (hint) {
      const p = document.createElement('p');
      p.className = 'modal-hint';
      p.textContent = hint;
      d.appendChild(p);
    }

    const input = document.createElement('input');
    input.className = 'text-input';
    input.type = 'text';
    input.value = defaultValue;
    d.appendChild(input);

    const actions = document.createElement('div');
    actions.className = 'modal-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn';
    cancelBtn.textContent = '取消';

    const okBtn = document.createElement('button');
    okBtn.className = 'btn primary';
    okBtn.textContent = confirmLabel;

    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      d.close();
      resolve(val);
    };

    cancelBtn.onclick = () => finish(null);
    okBtn.onclick = () => {
      const v = input.value.trim();
      if (!v) return;
      finish(v);
    };
    d.oncancel = () => finish(null);
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing) okBtn.click();
    };

    actions.append(cancelBtn, okBtn);
    d.appendChild(actions);
    requestAnimationFrame(() => {
      input.focus();
      const dot = input.value.lastIndexOf('.');
      if (dot > 0) input.setSelectionRange(0, dot);
      else input.select();
    });
  });
}

// Mac CategoryEditor Modal (ported directly from Sources/CategoryUI/CategoryEditor.swift)
function openCategoryEditorModal({ workspaceKey, category = null, parent = null }) {
  const d = openModal(490);
  let chosenName = category?.name || '';
  let chosenIcon = category?.icon || 'folder';
  let chosenColor = category?.colorHex || null;
  let showAll = false;
  let iconQuery = '';

  const top = document.createElement('div');
  top.className = 'cat-editor-top';

  const badge = document.createElement('div');
  badge.className = 'cat-badge-preview';

  const headingWrap = document.createElement('div');
  headingWrap.className = 'cat-editor-heading';
  const titleEl = document.createElement('h3');
  titleEl.textContent = category ? '编辑分类' : '新建分类';
  headingWrap.appendChild(titleEl);
  if (parent) {
    const sub = document.createElement('small');
    sub.textContent = `在「${parent.name}」下新建子分类`;
    headingWrap.appendChild(sub);
  }
  const nameInput = document.createElement('input');
  nameInput.className = 'text-input';
  nameInput.placeholder = '分类名称';
  nameInput.value = chosenName;
  headingWrap.appendChild(nameInput);

  top.append(badge, headingWrap);
  d.appendChild(top);

  const colorLabel = document.createElement('div');
  colorLabel.className = 'cat-section-label';
  colorLabel.textContent = '颜色';
  d.appendChild(colorLabel);

  const swatchRow = document.createElement('div');
  swatchRow.className = 'cat-swatches';
  d.appendChild(swatchRow);

  const iconBar = document.createElement('div');
  iconBar.className = 'cat-icon-bar';
  const scopePicker = document.createElement('div');
  scopePicker.className = 'seg-picker';
  const recBtn = document.createElement('button');
  recBtn.textContent = '推荐';
  const allBtn = document.createElement('button');
  allBtn.textContent = '全部图标';
  scopePicker.append(recBtn, allBtn);

  const searchBox = document.createElement('input');
  searchBox.className = 'text-input cat-icon-search';
  searchBox.placeholder = '搜索图标';
  iconBar.append(scopePicker, searchBox);
  d.appendChild(iconBar);

  const grid = document.createElement('div');
  grid.className = 'cat-icon-grid';
  d.appendChild(grid);

  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn';
  cancelBtn.textContent = '取消';
  cancelBtn.onclick = () => d.close();

  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn primary';
  saveBtn.textContent = category ? '保存' : '创建';

  const refreshEditorVisuals = () => {
    const tint = resolveCategoryTint(chosenColor, isDark());
    badge.style.color = tint;
    badge.style.background = chosenColor ? `${tint}24` : 'var(--accent-soft)';
    badge.replaceChildren(makeIcon(chosenIcon, 22));

    swatchRow.replaceChildren();
    for (const col of CATEGORY_COLORS) {
      const sw = document.createElement('button');
      const sel = (chosenColor || '').toUpperCase() === (col.hex || '').toUpperCase();
      const swTint = resolveCategoryTint(col.hex, isDark());
      sw.className = 'cat-swatch' + (sel ? ' selected' : '');
      sw.title = col.name;
      sw.style.color = col.hex ? swTint : 'var(--accent)';
      sw.style.background = col.hex ? swTint : 'rgba(128,128,128,0.22)';
      if (sel) {
        const chk = makeIcon('check', 11);
        chk.style.color = col.hex ? (isDark() ? '#111' : '#fff') : 'var(--ink)';
        sw.appendChild(chk);
      }
      sw.onclick = () => {
        chosenColor = col.hex;
        refreshEditorVisuals();
      };
      swatchRow.appendChild(sw);
    }

    recBtn.classList.toggle('active', !showAll);
    allBtn.classList.toggle('active', showAll);

    const q = iconQuery.trim().toLowerCase();
    const candidates = q
      ? ALL_CATEGORY_ICONS.filter(
          (opt) => opt.name.toLowerCase().includes(q) || opt.id.toLowerCase().includes(q),
        )
      : showAll
        ? ALL_CATEGORY_ICONS
        : RECOMMENDED_CATEGORY_ICONS;

    grid.replaceChildren();
    for (const opt of candidates) {
      const cell = document.createElement('button');
      const sel = chosenIcon === opt.id;
      cell.className = 'cat-icon-cell' + (sel ? ' selected' : '');
      cell.title = opt.name;
      if (sel) {
        cell.style.color = tint;
        cell.style.background = chosenColor ? `${tint}24` : 'var(--accent-soft)';
      }
      cell.appendChild(makeIcon(opt.id, 19));
      cell.onclick = () => {
        chosenIcon = opt.id;
        refreshEditorVisuals();
      };
      grid.appendChild(cell);
    }
    saveBtn.disabled = !nameInput.value.trim();
  };

  recBtn.onclick = () => {
    showAll = false;
    iconQuery = '';
    searchBox.value = '';
    refreshEditorVisuals();
  };
  allBtn.onclick = () => {
    showAll = true;
    refreshEditorVisuals();
  };
  searchBox.oninput = () => {
    iconQuery = searchBox.value;
    if (iconQuery.trim()) showAll = true;
    refreshEditorVisuals();
  };
  nameInput.oninput = () => {
    saveBtn.disabled = !nameInput.value.trim();
  };

  const submit = async () => {
    const trimmed = nameInput.value.trim();
    if (!trimmed) return;
    saveBtn.disabled = true;
    try {
      await api('saveCategory', {
        workspaceKey,
        id: category?.id || null,
        parentId: parent?.id || null,
        name: trimmed,
        icon: chosenIcon,
        colorHex: chosenColor,
      });
      d.close();
    } catch (err) {
      saveBtn.disabled = false;
      toast(err);
    }
  };
  saveBtn.onclick = submit;
  nameInput.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) submit();
  };

  actions.append(cancelBtn, saveBtn);
  d.appendChild(actions);
  refreshEditorVisuals();
  requestAnimationFrame(() => {
    nameInput.focus();
    nameInput.select();
  });
}

// WebDAV connections are independent of sidebar selection.
async function openDavModal(accountId) {
  const accounts = await api('davAccounts');
  const cfg = accountId === 'new' ? {} : accounts.find((a) => a.id === accountId) || accounts[0] || {};
  const id = cfg.id || 'new';
  const d = openModal(560);
  d.oncancel = (e) => {
    if (davWorking) e.preventDefault();
  };

  const title = document.createElement('h2');
  title.className = 'modal-title';
  title.textContent = 'WebDAV 账号同步';
  d.appendChild(title);

  if (accounts.length) {
    const picker = document.createElement('select');
    const field = document.createElement('label');
    field.className = 'modal-field';
    field.textContent = '同步账号';
    picker.className = 'text-input';
    for (const item of accounts) picker.add(new Option(item.user + ' · ' + item.address, item.id));
    picker.add(new Option('添加账号…', 'new'));
    picker.value = id;
    picker.onchange = () => {
      d.close();
      openDavModal(picker.value).catch(toast);
    };
    field.appendChild(picker);
    d.appendChild(field);
  }
  const scope = document.createElement('p');
  scope.className = 'modal-hint';
  scope.textContent = '根目录下的笔记、附件和新增文件夹都会同步，包括未添加到侧栏的文件夹。';
  d.appendChild(scope);

  const parentInput = document.createElement('input');
  {
    const row = document.createElement('div');
    row.className = 'dav-target-row';
    parentInput.className = 'text-input';
    parentInput.readOnly = true;
    parentInput.placeholder = '请选择本地笔记根目录';
    parentInput.value = cfg.parent || '';
    parentInput.title = parentInput.value;
    const pickBtn = document.createElement('button');
    pickBtn.className = 'btn';
    pickBtn.textContent = '选择根目录…';
    const choose = async () => {
      try {
        const dir = await api('chooseParent');
        if (dir) {
          parentInput.value = dir;
          parentInput.title = dir;
          previewToken = null;
        }
      } catch (err) {
        toast(err);
      }
    };
    parentInput.onclick = choose;
    pickBtn.onclick = choose;
    row.append(parentInput, pickBtn);
    d.appendChild(row);
  }

  const mkField = (parentEl, lblText, val = '', type = 'text', placeholder = '') => {
    const lbl = document.createElement('label');
    lbl.className = 'modal-field';
    const inp = document.createElement('input');
    inp.type = type;
    if (type === 'checkbox') {
      inp.checked = Boolean(val);
      lbl.append(inp, ' ' + lblText);
    } else {
      inp.value = val;
      inp.placeholder = placeholder;
      lbl.append(lblText, inp);
    }
    parentEl.appendChild(lbl);
    return inp;
  };

  const addrInput = mkField(d, 'HTTPS 服务器地址', cfg.address || '', 'url', 'https://example.com/dav');
  const credGrid = document.createElement('div');
  credGrid.className = 'dav-grid';
  d.appendChild(credGrid);
  const userInput = mkField(credGrid, '用户名', cfg.user || '');
  const passInput = mkField(
    credGrid,
    '密码',
    '',
    'password',
    cfg.saved ? '已加密保存，留空沿用' : '请输入 WebDAV 密码',
  );
  const rememberBox = mkField(d, '在当前 Windows 用户下加密保存密码（safeStorage）', cfg.saved, 'checkbox');
  const autoBox = mkField(d, '每 10 分钟后台自动双向同步', cfg.auto, 'checkbox');
  autoBox.onchange = () => {
    if (autoBox.checked) rememberBox.checked = true;
  };
  rememberBox.onchange = () => {
    if (!rememberBox.checked) autoBox.checked = false;
  };

  const out = document.createElement('pre');
  out.className = 'dav-results';
  out.textContent = cfg.legacy
    ? '同步范围已扩大到整个根目录。请重新预览并确认双向同步后再启用自动同步。'
    : cfg.last
      ? `上次同步：${new Date(cfg.last).toLocaleString()}`
      : '首次接入请先「测试连接」并「预览」，确认无误后执行「仅下载」或「双向同步」。同步范围包含根目录和所有子目录中支持的文件。';
  davProgressNode = out;
  d.appendChild(out);

  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  d.appendChild(actions);

  let previewToken = null;
  const readOpts = () => ({
    address: addrInput.value.trim(),
    user: userInput.value.trim(),
    password: passInput.value,
    parent: parentInput?.value || '',
    remember: rememberBox.checked,
    auto: autoBox.checked,
  });

  const summarize = (acts, mode) => {
    const counts = {};
    for (const [a] of acts) {
      const k = mode === 'pull' && a.startsWith('上传') ? '跳过' : a;
      counts[k] = (counts[k] || 0) + 1;
    }
    return (
      Object.entries(counts)
        .map(([k, v]) => `${k} ${v}`)
        .join(' · ') || '两端一致'
    );
  };

  const executeDav = async (mode) => {
    const opt = readOpts();
    if (opt.auto && !opt.remember && mode === 'both') {
      out.textContent = '自动同步需要勾选加密保存密码。';
      return;
    }
    if (!opt.address || !opt.user) {
      out.textContent = '请填写 HTTPS 服务器地址和用户名。';
      return;
    }
    if (mode !== 'test' && !opt.parent) {
      out.textContent = '请先选择本地笔记根目录。';
      return;
    }
    if (['pull', 'both'].includes(mode) && previewToken !== JSON.stringify(opt)) {
      out.textContent = '请先点「预览」确认本次同步计划。';
      return;
    }
    davWorking = true;
    d.querySelectorAll('button,input,select').forEach((el) => (el.disabled = true));
    out.textContent = '正在连接…';
    try {
      const res = await api('sync', { mode, options: opt });
      if (mode === 'test') {
        previewToken = null;
        out.textContent = '连接成功 · 远端有 ' + res.length + ' 个目录。点击「预览全部」查看两端的变化。';
      } else {
        const rows = res;
        previewToken = mode === 'preview' ? JSON.stringify(opt) : null;
        const flat = rows.flatMap((r) => r.actions);
        if (mode !== 'preview') {
          if (opt.remember) passInput.value = '';
          passInput.placeholder = opt.remember ? '已加密保存，留空沿用' : '请输入 WebDAV 密码';
          if (mode === 'pull') autoBox.checked = false;
        }
        out.textContent = `${mode === 'preview' ? '预览计划' : '同步完成'} · ${summarize(flat, mode)}`;
        for (const r of rows) {
          const b = document.createElement('b');
          b.textContent = `${r.name} · ${summarize(r.actions || [], mode)}`;
          out.appendChild(b);
          if (r.actions?.length) {
            const det = document.createElement('details');
            const sum = document.createElement('summary');
            sum.textContent = `同步明细（${r.actions.length}）`;
            det.append(
              sum,
              r.actions
                .map(([a, p]) => `${mode === 'pull' && a.startsWith('上传') ? '跳过' : a}  ${p}`)
                .join('\n'),
            );
            out.appendChild(det);
          }
          if (r.id && mode !== 'preview' && r.actions?.some(([a]) => a === '冲突')) {
            const cBtn = document.createElement('button');
            cBtn.className = 'btn';
            cBtn.textContent = '打开冲突副本文件夹';
            cBtn.onclick = () => api('showConflicts', { id: r.id });
            out.appendChild(cBtn);
          }
        }
      }
    } catch (err) {
      out.textContent = cleanError(err);
      previewToken = null;
    } finally {
      davWorking = false;
      d.querySelectorAll('button,input,select').forEach((el) => (el.disabled = false));
    }
  };

  if (cfg.address) {
    const forgetBtn = document.createElement('button');
    forgetBtn.className = 'btn';
    forgetBtn.textContent = '清除连接';
    forgetBtn.onclick = async () => {
      await api('forgetDav', { id });
      d.close();
    };
    actions.appendChild(forgetBtn);
  }
  const mkAct = (txt, fn, primary = false) => {
    const b = document.createElement('button');
    b.className = 'btn' + (primary ? ' primary' : '');
    b.textContent = txt;
    b.onclick = fn;
    actions.appendChild(b);
  };
  mkAct('关闭', () => d.close());
  mkAct('测试连接', () => executeDav('test'));
  mkAct('预览全部', () => executeDav('preview'));
  mkAct('仅下载', () => executeDav('pull'));
  mkAct('双向同步', () => executeDav('both'), true);
}

// 10-minute background WebDAV auto-sync timer
setInterval(async () => {
  if (davWorking || dialogEl.open || appState?.editor?.dirty) return;
  try {
    for (const account of await api('davAccounts')) {
      if (!account.auto) continue;
      try {
        const rows = await api('sync', { mode: 'both', options: { ...account, scheduled: true } });
        const pending = rows.flatMap((row) => row.actions).filter(([a]) => a === '单侧删除' || a === '冲突');
        if (pending.length) toast(account.user + ' 有 ' + pending.length + ' 项需要核对，请打开 WebDAV 预览。');
      } catch (err) {
        toast(err);
      }
    }
  } catch (err) {
    toast(err);
  }
}, 600_000);

// ---------------- Wire Button Clicks & Keyboard Shortcuts ----------------
async function createNewDocFlow(isHtml = false) {
  const activeWs = appState?.workspaces?.find((w) => w.key === appState.activeWorkspaceKey);
  if (!activeWs || activeWs.isLocal) {
    await api('addWorkspace');
    return;
  }
  const defaultName = isHtml ? '未命名.html' : '未命名.md';
  const name = await promptTextModal({
    title: isHtml ? '新建 HTML' : '新建 Markdown',
    defaultValue: defaultName,
    hint: `将在「${activeWs.name}」中创建文档`,
    confirmLabel: '创建',
  });
  if (!name) return;
  await api('createNote', {
    name,
    html: isHtml,
    categoryId: selectedCategoryId,
    workspaceKey: activeWs.key,
  });
}

function toggleSidebar() {
  const sb = $('#sidebar');
  const sp = $('#sidebarSplitter');
  const nextHidden = !sb.hidden;
  sb.hidden = nextHidden;
  sp.hidden = nextHidden;
  scheduleBoundsSync();
}

function toggleSearchBar(forceOpen = false) {
  const bar = $('#searchBar');
  if (forceOpen || bar.hidden) {
    bar.hidden = false;
    $('#searchInput').focus();
    $('#searchInput').select();
  } else {
    bar.hidden = true;
    searchQuery = '';
    $('#searchInput').value = '';
    renderSidebar();
  }
}

$('#wsMenuBtn').onclick = () => api('popupMenu', { kind: 'workspaceMenu' });
$('#wsAddTopBtn').onclick = () => api('addWorkspace').catch(toast);
$('#wsAddBottomBtn').onclick = () => api('addWorkspace').catch(toast);
$('#davQuickBtn').onclick = () => openDavModal().catch(toast);
$('#searchToggleBtn').onclick = () => toggleSearchBar();
$('#searchClearBtn').onclick = () => toggleSearchBar(false);
$('#searchInput').oninput = (e) => {
  searchQuery = e.target.value;
  renderSidebar();
};
$('#searchInput').onkeydown = (e) => {
  if (e.key === 'Escape') toggleSearchBar(false);
};

$('#newMdBtn').onclick = () => createNewDocFlow(false).catch(toast);
$('#refreshWsBtn').onclick = () => api('refreshWorkspaces').catch(toast);
$('#plusMenuBtn').onclick = () =>
  api('popupMenu', { kind: 'sidebarPlusMenu', payload: { workspaceKey: selectedWorkspaceKey } });

$('#toggleSidebarBtn').onclick = toggleSidebar;
$('#addPreviewBtn').onclick = () => api('popupMenu', { kind: 'addPreviewMenu' });
$('#editModeBtn').onclick = () => {
  const cur = Boolean(appState?.editor?.editMode);
  api('setEditMode', { enabled: !cur }).catch(toast);
};
$('#openOriginalBtn').onclick = () => api('openOriginalDialog', { categoryId: selectedCategoryId }).catch(toast);
$('#reloadHtmlBtn').onclick = () => api('reloadHtml').catch(toast);
$('#saveHtmlBtn').onclick = () => api('saveCurrent').catch(toast);
$('#extMarketBtn').onclick = () => api('openExtensions').catch(toast);
$('#settingsMenuBtn').onclick = () => api('popupMenu', { kind: 'workspaceToolsMenu' });
$('#pluginManageBtn').onclick = () => api('popupMenu', { kind: 'pluginManageMenu' });

$('#emptyNewBtn').onclick = () => createNewDocFlow(false).catch(toast);
$('#emptyOpenBtn').onclick = () => api('openOriginalDialog').catch(toast);
$('#emptyDavBtn').onclick = () => openDavModal().catch(toast);

window.addEventListener(
  'keydown',
  (e) => {
    if (dialogEl.open || (!e.ctrlKey && !e.metaKey)) return;
    const k = e.key.toLowerCase();
    if (e.shiftKey && k === 'l') {
      e.preventDefault();
      toggleSidebar();
      return;
    }
    if (e.shiftKey) return;
    if (k === 'n') {
      e.preventDefault();
      createNewDocFlow(false).catch(toast);
    } else if (k === 'o') {
      e.preventDefault();
      api('openOriginalDialog', { categoryId: selectedCategoryId }).catch(toast);
    } else if (k === 's') {
      e.preventDefault();
      api('saveCurrent').catch(toast);
    } else if (k === 'w') {
      if (appState?.editor?.activeFile) {
        e.preventDefault();
        api('closeTab', { file: appState.editor.activeFile }).catch(toast);
      }
    } else if (k === 'k') {
      e.preventDefault();
      if ($('#sidebar').hidden) toggleSidebar();
      toggleSearchBar(true);
    } else if (k === 'e') {
      if (appState?.editor?.activeFile) {
        e.preventDefault();
        $('#editModeBtn').click();
      }
    }
  },
  true,
);

// ---------------- Subscribe to Main Process Push Events ----------------
function applyFullState(state) {
  appState = state;
  document.documentElement.classList.toggle('dark', state.theme === 'dark');
  if (state.disclosure) applyDisclosureCommand(state.disclosure);
  renderSidebar();
  renderToolbar();
  renderPlugins();
  renderBoard();
  scheduleBoundsSync();
}

window.pw.onState(applyFullState);
window.pw.onToast(toast);
window.pw.onProgress(({ i, n, rel }) => {
  if (davProgressNode?.isConnected) {
    davProgressNode.textContent = `同步进度 ${i} / ${n}  ·  ${rel}`;
  }
});
window.pw.onCategoryEdit((payload) => openCategoryEditorModal(payload));
window.pw.onOpenDav(() => openDavModal().catch(toast));
window.pw.onPromptAction(async (payload) => {
  try {
    if (payload.action === 'create') {
      await createNewDocFlow(Boolean(payload.html));
    } else if (payload.action === 'rename' && payload.item) {
      const next = await promptTextModal({
        title: '改名',
        defaultValue: payload.item.name,
        confirmLabel: '保存',
      });
      if (next && next !== payload.item.name) {
        await api('renameFile', {
          workspaceKey: payload.workspaceKey,
          itemId: payload.item.id,
          newName: next,
        });
      }
    }
  } catch (err) {
    toast(err);
  }
});

new ResizeObserver(() => {
  renderBoard();
  updateTabArrows();
  scheduleBoundsSync();
}).observe($('#boardArea'));

window.addEventListener('resize', () => {
  renderBoard();
  updateTabArrows();
  scheduleBoundsSync();
});

// Initial boot
api('init').then(applyFullState).catch(toast);
