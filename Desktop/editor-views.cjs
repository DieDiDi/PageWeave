const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  BrowserWindow,
  WebContentsView,
  dialog,
  session,
  shell,
  ipcMain,
} = require('electron');
const { ensureNotesService } = require('./notes-service.cjs');
const { DocumentPreviewLayout } = require('./layout-tree.cjs');
const { docIdForPath } = require('./mcp-host.cjs');

const HTML_ASSET_MIMES = {
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
};

function isHtmlPath(filePath) {
  return /\.html?$/i.test(filePath || '');
}

function isMarkdownPath(filePath) {
  return /\.(md|markdown|mdx|c\.md)$/i.test(filePath || '');
}

function normSlashLower(p) {
  return String(p || '').replaceAll('\\', '/').toLowerCase();
}

function sameFile(a, b) {
  if (!a || !b) return false;
  return normSlashLower(path.resolve(a)) === normSlashLower(path.resolve(b));
}

// Injected selection & preview-to-source mapping script ported from NotesContentController+PluginContext.swift
// Adapted with cross-platform path comparison for Windows drive paths in Yank Note.
const YN_PLUGIN_SELECTION_JS = `
const __pwSamePath = (a, b) => String(a || '').replaceAll('\\\\', '/').toLowerCase() === String(b || '').replaceAll('\\\\', '/').toLowerCase();
const pluginEditLimit = 160000;

function __pwEnsureTracker(ctx, editor, monaco) {
  if (window.__pmasterPluginSelection) return window.__pmasterPluginSelection;
  let frameDocument;
  let detach;
  let remembered;
  let point;
  let sourceModel;
  let rendered;
  let notification;
  const marks = editor.createDecorationsCollection();
  if (!document.getElementById('pw-preview-match-style')) {
    const style = document.createElement('style');
    style.id = 'pw-preview-match-style';
    style.textContent = '.monaco-editor .pageweave-preview-match { background:#279dea55; box-shadow:inset 0 -2px #279dea; }';
    document.head.appendChild(style);
  }

  const inlineTags = new Set(['STRONG', 'EM', 'S', 'DEL', 'MARK', 'SUB', 'SUP', 'CODE', 'A']);
  const focusedPreview = (root) => root.ownerDocument.defaultView?.frameElement === document.activeElement;
  const insidePreview = (root, range) => !!range && root.contains(range.startContainer) && root.contains(range.endContainer);
  const boundaryLength = (node) => (node.nodeType === 3 ? node.data.length : node.childNodes.length);

  function readPreviewRange(sel, root, tree) {
    if (!sel?.rangeCount) return null;
    const owner = root.ownerDocument;
    let range = sel.getRangeAt(0);
    if (!insidePreview(root, range)) {
      const composed = sel.getComposedRanges?.({ shadowRoots: tree === owner ? [] : [tree] })?.[0];
      if (!insidePreview(root, composed)) return null;
      range = owner.createRange();
      range.setStart(composed.startContainer, composed.startOffset);
      range.setEnd(composed.endContainer, composed.endOffset);
    }
    if (range.collapsed) return null;
    const text = sel.toString() || range.toString();
    return text ? { range, text } : null;
  }

  function readPreviewSelection(root) {
    const owner = root.ownerDocument;
    const tree = root.getRootNode();
    return readPreviewRange(owner.getSelection(), root, tree) ??
      (tree === owner ? null : readPreviewRange(tree.getSelection?.(), root, tree));
  }

  function previewBlock(node, root, lineAttributes) {
    if (node.nodeType !== 3) return null;
    const block = node.parentElement?.closest('p,h1,h2,h3,h4,h5,h6,li,td,th,pre');
    return block && root.contains(block) && block.matches(lineAttributes) ? block : null;
  }

  function previewInlineWrappers(node, block) {
    const wrappers = [];
    for (let parent = node.parentElement; parent && parent !== block; parent = parent.parentElement) {
      if (parent.tagName === 'SPAN' && block.tagName === 'PRE') continue;
      if (!inlineTags.has(parent.tagName)) return null;
      wrappers.push(parent);
    }
    return wrappers;
  }

  function mapPreviewBoundary(block, node, offset, range, firstAttr, lastAttr, model) {
    const first = Number(block.getAttribute(firstAttr));
    const last = Number(block.getAttribute(lastAttr)) - 1;
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1 || last < first || last > model.getLineCount()) return null;
    const start = model.getOffsetAt({ lineNumber: first, column: 1 });
    const original = model.getValueInRange(new monaco.Range(first, 1, last, model.getLineMaxColumn(last)));
    if (original.length > 100000) return null;
    const source = original.replace(/\\r\\n/g, '\\n');
    const walk = block.ownerDocument.createTreeWalker(block, 4);
    const runs = [];
    let target = -1;
    for (let text = walk.nextNode(); text; text = walk.nextNode()) {
      if (!text.data) continue;
      if (!previewInlineWrappers(text, block) && range.intersectsNode(text)) return null;
      if (text === node) target = runs.length;
      runs.push(text.data);
    }
    if (target < 0 || offset > node.data.length) return null;
    let earliest = 0;
    let latest = source.length;
    for (let i = 0; i <= target; i++) {
      const match = source.indexOf(runs[i], earliest);
      if (match < 0) return null;
      earliest = match + (i === target ? 0 : runs[i].length);
    }
    for (let i = runs.length - 1; i >= target; i--) {
      const match = source.lastIndexOf(runs[i], latest - runs[i].length);
      if (match < 0 || match + runs[i].length > latest) return null;
      latest = match;
    }
    if (earliest !== latest) return null;
    const normalized = earliest + offset;
    const crCount = original.includes('\\r\\n') ? source.slice(0, normalized).split('\\n').length - 1 : 0;
    return start + normalized + crCount;
  }

  function mapPreviewPluginRange(range, root, env, model) {
    if (model.getValue().replace(/\\r\\n/g, '\\n') !== env.source) return null;
    const { SOURCE_LINE_START: firstAttr, SOURCE_LINE_END: lastAttr } = ctx.args.DOM_ATTR_NAME;
    const lineAttributes = '[' + firstAttr + '][' + lastAttr + ']';
    const firstBlock = previewBlock(range.startContainer, root, lineAttributes);
    const lastBlock = previewBlock(range.endContainer, root, lineAttributes);
    if (!firstBlock || !lastBlock) return null;
    const firstWrappers = previewInlineWrappers(range.startContainer, firstBlock);
    const lastWrappers = previewInlineWrappers(range.endContainer, lastBlock);
    if (!firstWrappers || !lastWrappers || firstWrappers.length !== lastWrappers.length ||
        firstWrappers.some((el, i) => el !== lastWrappers[i])) return null;
    const start = mapPreviewBoundary(firstBlock, range.startContainer, range.startOffset, range, firstAttr, lastAttr, model);
    const end = mapPreviewBoundary(lastBlock, range.endContainer, range.endOffset, range, firstAttr, lastAttr, model);
    if (start === null || end === null || end <= start) return null;
    const from = model.getPositionAt(start);
    const to = model.getPositionAt(end);
    return new monaco.Range(from.lineNumber, from.column, to.lineNumber, to.column);
  }

  function reveal() {
    const target = remembered || point;
    if (!target || !ctx.store.state.showEditor || target.model !== editor.getModel() ||
        target.version !== target.model.getVersionId()) return;
    const range = target.range;
    if (!range) { marks.clear(); return; }
    marks.set([{ range, options: { inlineClassName: 'pageweave-preview-match' } }]);
    if (target === point) editor.revealRangeInCenter(range, monaco.editor.ScrollType.Immediate);
    else editor.revealRangeInCenterIfOutsideViewport(range, monaco.editor.ScrollType.Immediate);
  }

  function notify() {
    if (notification !== undefined) return;
    notification = setTimeout(() => {
      notification = undefined;
      window.webkit?.messageHandlers?.newApp3Notes?.postMessage({ action: 'pluginContextChanged' });
    }, 35);
  }

  function remember(root, env, activeModel, selection) {
    point = undefined;
    const { startContainer, startOffset, endContainer, endOffset } = selection.range;
    const bounds = remembered?.bounds;
    if (remembered?.model === activeModel && remembered.env === env && remembered.version === activeModel.getVersionId() &&
        bounds.startContainer === startContainer && bounds.endContainer === endContainer &&
        bounds.startOffset === startOffset && bounds.endOffset === endOffset) return;
    remembered = {
      root, env, model: activeModel, version: activeModel.getVersionId(),
      range: rendered === env ? mapPreviewPluginRange(selection.range, root, env, activeModel) : null,
      text: selection.text, domText: selection.range.toString(),
      bounds: { startContainer, startOffset, endContainer, endOffset },
    };
    sourceModel = undefined;
    reveal();
  }

  function attach(owner) {
    if (!owner || frameDocument === owner) return;
    detach?.();
    frameDocument = owner;
    rendered = ctx.view.getRenderEnv();
    remembered = undefined;
    point = undefined;
    let selectionTimer;

    function capture(clear) {
      const root = ctx.view.getViewDom();
      if (root?.ownerDocument !== owner) return;
      const env = ctx.view.getRenderEnv();
      const activeModel = ctx.editor.getEditor()?.getModel();
      if (!env?.file || !activeModel || ctx.doc.toUri(env.file) !== activeModel.uri.toString()) return;
      const selection = readPreviewSelection(root);
      if (selection) { remember(root, env, activeModel, selection); notify(); }
      else if (clear) { remembered = undefined; marks.clear(); notify(); }
    }

    const changed = () => {
      clearTimeout(selectionTimer);
      selectionTimer = setTimeout(() => { if (owner.hasFocus()) capture(false); }, 35);
    };
    const interacted = (ev) => {
      const root = ctx.view.getViewDom();
      if (!root || (!root.contains(ev.target) && !ev.composedPath().includes(root))) return;
      clearTimeout(selectionTimer);
      capture(true);
    };

    owner.addEventListener('selectionchange', changed);
    owner.addEventListener('pointerup', interacted, true);
    owner.addEventListener('keyup', interacted, true);
    detach = () => {
      clearTimeout(selectionTimer);
      owner.removeEventListener('selectionchange', changed);
      owner.removeEventListener('pointerup', interacted, true);
      owner.removeEventListener('keyup', interacted, true);
    };
  }

  function focusSource() {
    remembered = undefined;
    point = undefined;
    marks.clear();
    sourceModel = editor.getModel();
    notify();
  }

  editor.onDidFocusEditorText(focusSource);
  editor.onDidChangeCursorSelection(() => { if (editor.hasTextFocus()) focusSource(); else notify(); });
  editor.onDidChangeModel(() => { remembered = undefined; point = undefined; sourceModel = undefined; notify(); });
  editor.onDidChangeModelContent(() => { remembered = undefined; point = undefined; marks.clear(); notify(); });
  ctx.registerHook('VIEW_RENDERED', () => { attach(ctx.view.getViewDom()?.ownerDocument); rendered = ctx.view.getRenderEnv(); notify(); });
  ctx.registerHook('VIEW_RENDER_IFRAME_READY', ({ iframe }) => attach(iframe.contentDocument));

  window.__pmasterPluginSelection = {
    reveal,
    mapPreviewPluginRange,
    get pointed() { return !!point; },
    pick(x, y) {
      const root = ctx.view.getViewDom();
      const env = ctx.view.getRenderEnv();
      const model = editor.getModel();
      if (!root || !env?.file || !model || ctx.doc.toUri(env.file) !== model.uri.toString()) return;
      attach(root.ownerDocument);
      const selection = readPreviewSelection(root);
      if (selection) { remember(root, env, model, selection); reveal(); return; }
      remembered = point = sourceModel = undefined;
      marks.clear();
      const target = root.getRootNode().elementFromPoint?.(x, y);
      const attr = ctx.args.DOM_ATTR_NAME.SOURCE_LINE_START;
      const block = target?.closest('[' + attr + ']');
      const line = Number(block?.getAttribute(attr));
      if (block && root.contains(block) && Number.isInteger(line) && line > 0 && line <= model.getLineCount() &&
          env.source === model.getValue().replace(/\\r\\n/g, '\\n')) {
        point = { model, version: model.getVersionId(), range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)) };
        reveal();
      }
      notify();
    },
    locate(range, select) {
      if (select) {
        const root = ctx.view.getViewDom();
        root?.ownerDocument.getSelection()?.removeAllRanges();
        root?.getRootNode()?.getSelection?.()?.removeAllRanges();
        focusSource();
        editor.setSelection(range);
      } else {
        marks.set([{ range, options: { inlineClassName: 'pageweave-preview-match' } }]);
      }
      editor.revealRangeInCenter(range, monaco.editor.ScrollType.Immediate);
    },
    read(root, env, activeModel) {
      attach(root.ownerDocument);
      const focused = focusedPreview(root);
      const selected = readPreviewSelection(root);
      if (focused && selected) { remember(root, env, activeModel, selected); return { ...selected, preferred: true }; }
      if (focused && root.ownerDocument.hasFocus()) return null;
      if (remembered?.root === root && remembered.env === env && remembered.model === activeModel &&
          remembered.version === activeModel.getVersionId() && insidePreview(root, remembered.bounds)) {
        const { startContainer, startOffset, endContainer, endOffset } = remembered.bounds;
        if (startOffset <= boundaryLength(startContainer) && endOffset <= boundaryLength(endContainer)) {
          const r = root.ownerDocument.createRange();
          r.setStart(startContainer, startOffset);
          r.setEnd(endContainer, endOffset);
          if (!r.collapsed && r.toString() === remembered.domText) {
            return { range: r, text: remembered.text, preferred: true };
          }
        }
      }
      if (ctx.store.state.showEditor && sourceModel === activeModel) return null;
      return selected && { ...selected, preferred: false };
    },
    didRender(env) { return rendered === env; },
  };
  return window.__pmasterPluginSelection;
}

function __pwCurrentSelection(ctx, state, editor, model, monaco) {
  const tracker = __pwEnsureTracker(ctx, editor, monaco);
  const selected = state.showEditor ? editor.getSelections() : null;
  const range = selected?.length === 1 && !selected[0].isEmpty() ? selected[0] : null;
  let preview = null;
  if (state.showView) {
    const root = ctx.view.getViewDom();
    const env = ctx.view.getRenderEnv();
    if (root && env?.file && ctx.doc.toUri(env.file) === model.uri.toString()) {
      const sel = tracker.read(root, env, model);
      if (sel) {
        const mapped = tracker.didRender(env) ? tracker.mapPreviewPluginRange(sel.range, root, env, model) : null;
        preview = { kind: 'preview', text: sel.text, preferred: sel.preferred, range: mapped };
      }
    }
  }
  if (preview && (preview.preferred || !state.showEditor)) return preview;
  if (tracker.pointed && state.showView) return null;
  if (range) return { kind: 'source', text: model.getValueInRange(range), range };
  return editor.hasTextFocus() ? null : preview;
}

function __pwEditRange(ctx, state, editor, model, monaco, scope, selection = undefined) {
  if (scope === 'document') return { kind: 'document', range: model.getFullModelRange() };
  if (scope === 'script') {
    const ranges = editor.getSelections();
    return ranges?.length === 1 ? { kind: 'source', range: ranges[0] } : null;
  }
  if (selection === undefined) selection = __pwCurrentSelection(ctx, state, editor, model, monaco);
  if (scope === 'selection') return selection;
  if (scope !== 'cursor') return null;
  if (!selection && state.showView && window.__pmasterPluginSelection?.pointed) return null;
  const inPreview = selection?.kind === 'preview';
  const position = inPreview
    ? selection.range?.getEndPosition()
    : state.showEditor && editor.getSelections()?.length === 1
      ? editor.getPosition()
      : null;
  if (!position) return null;
  return {
    kind: inPreview ? 'preview-cursor' : 'source-cursor',
    range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column),
  };
}

function __pwRevision(model, { kind, range }) {
  return [
    model.id,
    model.getVersionId(),
    kind,
    model.getOffsetAt(range.getStartPosition()),
    model.getOffsetAt(range.getEndPosition()),
  ].join(':');
}
`;

const YN_EMBEDDED_APPEARANCE_JS = `
(() => {
  if (window.__pwAppearanceInstalled) return;
  window.__pwAppearanceInstalled = true;
  const pane = new URLSearchParams(location.search).get('newapp3-pane');
  document.documentElement.dataset.newapp3Pane = ['settings', 'market'].includes(pane) ? pane : 'workspace';
  window.__newApp3Report = (action, value = null) => {
    window.webkit?.messageHandlers?.newApp3Notes?.postMessage({ action, value });
  };
  window.__newApp3Reload = () => window.__newApp3Report('reload');
  const style = document.createElement('style');
  style.textContent =
    '.layout > .header, .layout > .footer, .layout > .main > .left,' +
    '.layout .right-before, .layout .terminal, html[data-newapp3-pane="settings"] .layout,' +
    'html[data-newapp3-pane="market"] .layout { display: none !important; }' +
    'html[data-newapp3-pane="settings"] .editor-wrapper { width: min(920px, calc(100vw - 28px)); }' +
    'html[data-newapp3-pane="settings"] .mask-wrapper:has(.editor-wrapper) { padding-top: 16px; }';
  document.head.appendChild(style);

  window.__pmasterSetDocumentLayout = (source, split, files, path) => {
    const ctx = window.ctx;
    if (ctx.store.state.showView && ctx.view.getRenderEnv()?.file) {
      const y = ctx.view.getScrollTop();
      window.__pwRestorePreview = () => {
        if (!ctx.store.state.showView) return;
        window.__pwRestorePreview = null;
        if (y) ctx.view.scrollTopTo(y);
      };
    }
    if (split) window.__newApp3SetEditMode?.(true, files, path);
    else window.__newApp3SetEditMode?.(false, [], '');
    window.__pmasterShowSource(source, split);
  };

  window.__pmasterShowSource = (source, split = false) => {
    const ctx = window.ctx;
    const state = ctx.store.state;
    state.showSide = false;
    state.showEditor = source || split;
    state.showView = !source || split;
    ctx.layout.emitResize();
    ctx.lib.vue.nextTick(() => {
      if (source || split) {
        window.__pmasterPluginSelection?.reveal();
        if (!split) ctx.editor.getEditor()?.focus();
      }
      if ((!source || split) && ctx.view.getRenderEnv()?.file?.absolutePath !== state.currentFile?.absolutePath) {
        ctx.view.render();
      }
    });
  };
})();
`;

const BOARD_POSITION_JS = `
(async (opts) => {
  const { board, split, multiple, p, s } = opts;
  const root = document.documentElement;
  if (!document.getElementById('pw-board-position')) {
    const style = document.createElement('style');
    style.id = 'pw-board-position';
    style.textContent = \`
      [data-pw-multi] .floating-editor-hint,
      [data-pw-split] .floating-editor-hint,
      [data-pw-board] body > #preview > header,
      [data-pw-split] .layout.newapp3-edit-mode .newapp3-preview-heading,
      [data-pw-split] .layout.newapp3-edit-mode .newapp3-source-heading,
      [data-pw-split] .layout.newapp3-edit-mode .content > .editor > .sash-left,
      [data-pw-split] .layout.newapp3-edit-mode .content-right-side,
      [data-pw-split] body.split > #source > header,
      [data-pw-split] body.split > #divider { display: none !important }
      [data-pw-board] .layout .markdown-view { padding: 14px !important }
      [data-pw-split] .layout.newapp3-edit-mode .newapp3-preview-frame { padding: 0 !important }
      [data-pw-split] .layout.newapp3-edit-mode .newapp3-preview-card { border: 0 !important; border-radius: 0 !important }
      [data-pw-split], [data-pw-split] body,
      [data-pw-split] .layout, [data-pw-split] .layout .main, [data-pw-split] .layout .right,
      [data-pw-split] .layout.newapp3-edit-mode .content,
      [data-pw-split] body.split { position: relative; background: transparent !important }
      [data-pw-split] .layout.newapp3-edit-mode .content > .preview,
      [data-pw-split] body.split > #preview {
        position: absolute !important; border: 0 !important; overflow: hidden;
        left: var(--pw-x) !important; top: var(--pw-y) !important;
        width: var(--pw-w) !important; height: var(--pw-h) !important;
        border-radius: 0 0 6px 6px;
        background: var(--g-color-98, #fff) !important;
      }
      @media (prefers-color-scheme: dark) {
        [data-pw-split] .layout.newapp3-edit-mode .content > .preview { background: #1e1e20 !important; }
      }
      [data-pw-split] .layout.newapp3-edit-mode .content > .editor,
      [data-pw-split] body.split > #source {
        position: absolute !important; border: 0 !important; overflow: hidden;
        left: var(--pw-sx) !important; top: var(--pw-sy) !important;
        width: var(--pw-sw) !important; height: var(--pw-sh) !important;
        background: var(--g-color-98, #fff) !important;
      }
      @media (prefers-color-scheme: dark) {
        [data-pw-split] .layout.newapp3-edit-mode .content > .editor,
        [data-pw-split] body.split > #source { background: #25272c !important; }
      }
    \`;
    document.head.appendChild(style);
  }

  // Install transparent gap mouse passthrough so headers & dividers in main UI work seamlessly in split mode
  window.__pwActiveRects = split ? { p, s } : null;
  if (!window.__pwGapListenerInstalled) {
    window.__pwGapListenerInstalled = true;
    let gapDragging = false;
    const inRect = (x, y, r) => r && x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3];
    const forward = (type, e) => {
      const rects = window.__pwActiveRects;
      if (!rects) return;
      const hitContent = inRect(e.clientX, e.clientY, rects.p) || inRect(e.clientX, e.clientY, rects.s);
      if (type === 'mousedown' && !hitContent) {
        gapDragging = true;
        e.preventDefault();
        e.stopPropagation();
        window.__pwBoardPassthrough?.({ type, x: e.clientX, y: e.clientY, button: e.button, detail: e.detail });
      } else if (type === 'mousemove' && (gapDragging || !hitContent)) {
        window.__pwBoardPassthrough?.({ type, x: e.clientX, y: e.clientY, buttons: e.buttons });
      } else if (type === 'mouseup' && (gapDragging || !hitContent)) {
        gapDragging = false;
        window.__pwBoardPassthrough?.({ type, x: e.clientX, y: e.clientY, button: e.button });
      } else if (type === 'dblclick' && !hitContent) {
        e.preventDefault();
        window.__pwBoardPassthrough?.({ type, x: e.clientX, y: e.clientY });
      }
    };
    for (const t of ['mousedown', 'mousemove', 'mouseup', 'dblclick']) {
      window.addEventListener(t, (e) => forward(t, e), true);
    }
  }

  // Also report clicks inside preview body so host can activate non-active preview panes
  if (!window.__pwClickObserverInstalled) {
    window.__pwClickObserverInstalled = true;
    window.addEventListener('mouseup', (e) => {
      if (e.button !== 0) return;
      if (!root.hasAttribute('data-pw-board') || window.__pwActiveRects) return;
      window.__pwBoardPassthrough?.({ type: 'previewClick', x: e.clientX, y: e.clientY });
    }, true);
  }

  const activated = split && !root.hasAttribute('data-pw-split');
  if (multiple && document.querySelector('.floating-editor-active')) {
    window.ctx?.action?.getActionHandler?.('layout.hide-floating-editor')?.();
  }
  root.toggleAttribute('data-pw-board', board);
  root.toggleAttribute('data-pw-multi', multiple);
  root.toggleAttribute('data-pw-split', split);
  if (split) {
    ['x', 'y', 'w', 'h'].forEach((k, i) => {
      root.style.setProperty('--pw-' + k, p[i] + 'px');
      root.style.setProperty('--pw-s' + k, s[i] + 'px');
    });
  }
  window.ctx?.layout?.emitResize?.();
  window.__pwRestorePreview?.();
  window.htmlEditor?.boardLayout?.(activated);
  if (split && window.ctx) {
    await window.ctx.lib.vue.nextTick();
    const editor = window.ctx.editor.getEditor();
    editor?.layout();
    if (activated) {
      window.__pmasterPluginSelection?.reveal?.();
      editor?.render(true);
    }
  }
  return true;
})
`;

class HtmlPageView {
  constructor({ file, win, onDirtyChange, onPassthrough }) {
    this.file = path.resolve(file);
    this.win = win;
    this.onDirtyChange = onDirtyChange;
    this.onPassthrough = onPassthrough;
    this.dirty = false;
    this.sourceMode = false;
    this.split = false;
    this.captures = new Map();
    this.partition = 'html-' + randomUUID();
    this.view = null;
    this.originalBytes = null;
    this.bom = false;
    this.eol = '\n';
    this.baseline = '';
  }

  async init() {
    const editorHtmlPath = [
      path.resolve(__dirname, 'generated/html-editor.html'),
      path.resolve(__dirname, '../HTMLEditor/dist/editor.html'),
    ].find((p) => fs.existsSync(p));
    if (!editorHtmlPath) throw new Error('未找到 HTML 编辑器资源（HTMLEditor/dist/editor.html）。');

    const bytes = fs.readFileSync(this.file);
    if (bytes.length > 20 * 1024 * 1024) throw new Error('HTML 文档超过 20 MB。');
    this.originalBytes = bytes;
    this.bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const bodyBytes = this.bom ? bytes.subarray(3) : bytes;
    if (!require('node:buffer').isUtf8(bodyBytes) || bodyBytes.includes(0)) {
      throw new Error('HTML 需要使用 UTF-8 编码，原文件未修改。');
    }
    const rawText = bodyBytes.toString('utf8');
    this.eol = rawText.includes('\r\n') ? '\r\n' : rawText.includes('\r') ? '\r' : '\n';
    this.baseline = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    const docDirReal = fs.realpathSync(path.dirname(this.file));
    const sess = session.fromPartition(this.partition, { cache: false });
    sess.protocol.handle('pageweave', (req) => {
      try {
        const u = new URL(req.url);
        if (u.hostname !== 'assets') return new Response('Forbidden', { status: 403 });
        const ext = path.extname(u.pathname).toLowerCase();
        const mime = HTML_ASSET_MIMES[ext];
        if (!mime) return new Response('Unsupported', { status: 415 });
        const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
        const candidate = path.resolve(docDirReal, rel);
        const lst = fs.lstatSync(candidate, { throwIfNoEntry: false });
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) return new Response('Not Found', { status: 404 });
        const real = fs.realpathSync(candidate);
        if (!real.toLowerCase().startsWith((docDirReal + path.sep).toLowerCase())) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response(fs.readFileSync(real), {
          status: 200,
          headers: { 'Content-Type': mime },
        });
      } catch {
        return new Response('Error', { status: 500 });
      }
    });

    this.view = new WebContentsView({
      webPreferences: {
        session: sess,
        preload: path.join(__dirname, 'html-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
      },
    });
    this.view.setBackgroundColor('#00000000');
    this.view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.view.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith('file://') && url !== 'about:blank' && url !== 'about:srcdoc') {
        e.preventDefault();
      }
    });

    this._ipcDirty = (e, dirty) => {
      if (e.sender === this.view?.webContents) {
        this.dirty = Boolean(dirty);
        this.onDirtyChange?.();
      }
    };
    this._ipcPass = (e, payload) => {
      if (e.sender === this.view?.webContents) {
        this.onPassthrough?.(this.file, payload);
      }
    };
    ipcMain.on('html-change', this._ipcDirty);
    ipcMain.on('board-passthrough', this._ipcPass);

    this.win.contentView.addChildView(this.view);
    this.view.setVisible(false);
    await this.view.webContents.loadFile(editorHtmlPath);

    for (let i = 0; i < 120; i++) {
      const ok = await this.view.webContents.executeJavaScript('!!window.htmlEditor');
      if (ok) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    let writable = true;
    try {
      fs.accessSync(this.file, fs.constants.W_OK);
    } catch {
      writable = false;
    }

    await this.view.webContents.executeJavaScript(
      `window.htmlEditor.open(${JSON.stringify(this.baseline)}, 'preview', ${JSON.stringify(writable)}, ${JSON.stringify(randomUUID())}); true;`,
    );
  }

  get matchesDisk() {
    try {
      return Buffer.compare(fs.readFileSync(this.file), this.originalBytes) === 0;
    } catch {
      return false;
    }
  }

  checkDisk() {
    let writable = false;
    try {
      fs.accessSync(this.file, fs.constants.W_OK);
      writable = true;
    } catch {}
    if (!writable || !this.matchesDisk) {
      throw new Error('磁盘上的 HTML 已变化或不可写。请先复制未保存的源码，再选择「从磁盘重新载入」。');
    }
  }

  async setLayout(source, split) {
    const mode = split ? 'split' : source ? 'source' : 'preview';
    await this.view.webContents.executeJavaScript(`window.htmlEditor.layout(${JSON.stringify(mode)}); true;`);
    this.sourceMode = source;
    this.split = split;
  }

  async getSource() {
    return this.view.webContents.executeJavaScript('window.htmlEditor.source()');
  }

  async locate(expected, from, to, select) {
    return this.view.webContents.executeJavaScript(
      `window.htmlEditor.locate(${JSON.stringify(expected)}, ${Number(from)}, ${Number(to)}, ${Boolean(select)})`,
    );
  }

  async pickPreview(x, y) {
    await this.view.webContents.executeJavaScript(`window.htmlEditor.pickPreview(${Number(x)}, ${Number(y)}); true;`);
  }

  async save() {
    const text = await this.getSource();
    if (text === this.baseline) return;
    this.checkDisk();
    const prefix = this.bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0);
    const body = Buffer.from(text.replace(/\n/g, this.eol), 'utf8');
    const out = Buffer.concat([prefix, body]);
    const tmp = path.join(path.dirname(this.file), `.pw-html-${randomUUID()}`);
    fs.writeFileSync(tmp, out, { flag: 'wx' });
    try {
      fs.renameSync(tmp, this.file);
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
    this.originalBytes = out;
    this.baseline = text;
    this.dirty = false;
    await this.view.webContents.executeJavaScript(`window.htmlEditor.markSaved(${JSON.stringify(text)}); true;`);
  }

  async snapshot() {
    return this.view.webContents.executeJavaScript('JSON.parse(JSON.stringify(window.htmlEditor.snapshot()))');
  }

  invalidate(owner) {
    const edit = this.captures.get(owner);
    if (!edit) return;
    this.captures.delete(owner);
    if (edit.pinned && this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents
        .executeJavaScript(`window.htmlEditor.release(${JSON.stringify(edit.token)}); true;`)
        .catch(() => {});
    }
  }

  invalidateAll(keepingTurns = false) {
    for (const [owner, edit] of [...this.captures.entries()]) {
      if (!keepingTurns || !edit.pinned) this.invalidate(owner);
    }
  }

  async capture(scope, owner, pinned = false) {
    this.invalidate(owner);
    const token = randomUUID();
    const res = await this.view.webContents.executeJavaScript(
      `window.htmlEditor.target(${JSON.stringify(scope)}, ${JSON.stringify(pinned ? token : '')})`,
    );
    if (!res || !res.revision) {
      throw new Error('无法定位 HTML 编辑范围，请在源码中重新选择。');
    }
    this.captures.set(owner, { token, scope, revision: res.revision, pinned });
    return {
      text: res.text,
      token,
      file: this.file,
      revision: res.revision,
      position: res.position,
    };
  }

  async replace(owner, token, text, patch = null) {
    const edit = this.captures.get(owner);
    if (!edit || edit.token !== token) throw new Error('HTML 编辑授权已过期。');
    this.captures.delete(owner);
    try {
      this.checkDisk();
      const ok = await this.view.webContents.executeJavaScript(
        `window.htmlEditor.replace(${JSON.stringify(edit.scope)}, ${JSON.stringify(edit.revision)}, ${JSON.stringify(text)}, ${JSON.stringify(edit.pinned ? token : '')}, ${JSON.stringify(patch || {})})`,
      );
      if (!ok) throw new Error('HTML 原编辑范围已变化或暂时不可写，请核对后重发。');
    } finally {
      if (edit.pinned) {
        this.view.webContents
          .executeJavaScript(`window.htmlEditor.release(${JSON.stringify(token)}); true;`)
          .catch(() => {});
      }
    }
  }

  async applyPlacement(placement, boardOrigin) {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    if (!placement) {
      this.view.setVisible(false);
      return;
    }
    this.view.setBounds({
      x: Math.round(boardOrigin.x + placement.frame.x),
      y: Math.round(boardOrigin.y + placement.frame.y),
      width: Math.max(0, Math.round(placement.frame.width)),
      height: Math.max(0, Math.round(placement.frame.height)),
    });
    this.view.setVisible(true);
    const p = placement.preview
      ? [
          placement.preview.x - placement.frame.x,
          placement.preview.y - placement.frame.y,
          placement.preview.width,
          placement.preview.height,
        ]
      : [0, 0, 0, 0];
    const s = placement.source
      ? [
          placement.source.x - placement.frame.x,
          placement.source.y - placement.frame.y,
          placement.source.width,
          placement.source.height,
        ]
      : [0, 0, 0, 0];
    await this.view.webContents.executeJavaScript(
      `${BOARD_POSITION_JS}(${JSON.stringify({
        board: Boolean(placement.preview),
        split: Boolean(placement.source),
        multiple: Boolean(placement.multiple),
        p,
        s,
      })})`,
    );
  }

  destroy() {
    ipcMain.removeListener('html-change', this._ipcDirty);
    ipcMain.removeListener('board-passthrough', this._ipcPass);
    if (this.view) {
      try {
        this.win.contentView.removeChildView(this.view);
      } catch {}
      try {
        this.view.webContents.close();
      } catch {}
      this.view = null;
    }
  }
}

class YankNoteRenderer {
  constructor({ originUrl, win, onMessage, onPassthrough }) {
    this.originUrl = originUrl;
    this.win = win;
    this.onMessage = onMessage;
    this.onPassthrough = onPassthrough;
    this.view = null;
    this.ready = false;
    this.currentFile = null;
    this.isMarkdown = true;
    this.encrypted = false;
    this.editingSource = false;
    this.editMode = false;
    this.captures = new Map();
  }

  async ensureLoaded(initialFile = null) {
    if (this.ready && this.view && !this.view.webContents.isDestroyed()) return;
    this.view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'yn-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
      },
    });
    this.view.setBackgroundColor('#00000000');
    const originObj = new URL(this.originUrl);

    this.view.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const u = new URL(url);
        if (['http:', 'https:', 'mailto:'].includes(u.protocol) && u.host !== originObj.host) {
          shell.openExternal(url);
        }
      } catch {}
      return { action: 'deny' };
    });

    this.view.webContents.on('will-navigate', (e, url) => {
      try {
        const u = new URL(url);
        if (u.host === originObj.host && u.protocol === originObj.protocol) return;
      } catch {}
      if (url === 'about:blank' || url === 'about:srcdoc') return;
      e.preventDefault();
      if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url);
    });

    this._ipcMsg = (e, body) => {
      if (e.sender === this.view?.webContents) {
        this.onMessage?.(this, body);
      }
    };
    this._ipcPass = (e, payload) => {
      if (e.sender === this.view?.webContents && this.currentFile) {
        this.onPassthrough?.(this.currentFile, payload);
      }
    };
    ipcMain.on('yn-message', this._ipcMsg);
    ipcMain.on('board-passthrough', this._ipcPass);

    this.win.contentView.addChildView(this.view);
    this.view.setVisible(false);

    const u = new URL(this.originUrl);
    u.searchParams.set('pmaster', '1');
    const resolvedInit = initialFile ? path.resolve(initialFile) : null;
    const driveRoot = path.parse(resolvedInit || process.cwd()).root || 'C:\\';
    u.searchParams.set('init-repo', '__root__' + driveRoot);
    if (resolvedInit) {
      const rel = '/' + resolvedInit.slice(driveRoot.length).replaceAll('\\', '/');
      u.searchParams.set('init-file', rel);
    }

    await this.view.webContents.loadURL(u.toString());
    await this.view.webContents.executeJavaScript(YN_EMBEDDED_APPEARANCE_JS);

    for (let i = 0; i < 150; i++) {
      const ok = await this.view.webContents.executeJavaScript('window.__pmasterReady === true');
      if (ok) {
        this.ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!this.ready) throw new Error('笔记编辑器启动超时，请重试。');
    await this.view.webContents.executeJavaScript(YN_EMBEDDED_APPEARANCE_JS);
  }

  async openFile(filePath, { preferredSource = false, editMode = false, previews = [], position = null } = {}) {
    const resolved = path.resolve(filePath);
    await this.ensureLoaded(resolved);
    const info = await this.view.webContents.executeJavaScript(`
      (async () => {
        const rawPath = ${JSON.stringify(resolved)};
        const title = ${JSON.stringify(path.basename(resolved))};
        const preferredSource = ${JSON.stringify(Boolean(preferredSource))};
        const editMode = ${JSON.stringify(Boolean(editMode))};
        const previews = ${JSON.stringify(previews)};
        const same = (a, b) => String(a || '').replaceAll('\\\\', '/').toLowerCase() === String(b || '').replaceAll('\\\\', '/').toLowerCase();
        const ctx = window.ctx;
        await ctx.doc.switchDocByPath(rawPath);
        // A new renderer can restore only the last tab's metadata. YankNote
        // skips a same-path switch even when that tab has no loaded content.
        const restored = ctx.store.state.currentFile;
        if (restored?.type === 'file' && !restored.status && !restored.absolutePath) {
          await ctx.doc.switchDoc({ ...restored }, { force: true });
        }
        const file = ctx.store.state.currentFile;
        if (!same(file?.absolutePath, rawPath) || (file.plain && !file.status)) {
          throw new Error('未能打开这个文件');
        }
        const markdown = ctx.doc.isMarkdownFile(file);
        const source = markdown ? preferredSource : !!file.plain;
        const split = editMode && markdown;
        const actualPath = file.absolutePath;
        const preview = { path: actualPath, title, repo: file.repo, docPath: file.path, encrypted: ctx.doc.isEncrypted(file) };
        const list = previews.map(p => ({ ...p, path: same(p.path, rawPath) ? actualPath : p.path.replaceAll('\\\\', '/') }));
        if (split) {
          const idx = list.findIndex(item => same(item.path, actualPath));
          if (idx === -1) list.push(preview);
          else list[idx] = preview;
        }
        window.__pmasterSetDocumentLayout(source, split, list, actualPath);
        if (markdown && ctx.editor.isDefault()) {
          const ed = ctx.editor.getEditor();
          const mo = ctx.editor.getMonaco();
          if (ed && mo) {
            ${YN_PLUGIN_SELECTION_JS}
            __pwEnsureTracker(ctx, ed, mo);
          }
        }
        return { markdown, source, encrypted: preview.encrypted, actualPath };
      })()
    `);

    this.currentFile = resolved;
    this.isMarkdown = Boolean(info.markdown);
    this.encrypted = Boolean(info.encrypted);
    this.editingSource = Boolean(info.source);
    this.editMode = Boolean(editMode && info.markdown);

    if (position) {
      await this.view.webContents
        .executeJavaScript(`
          (async () => {
            const ctx = window.ctx;
            await ctx.lib.vue.nextTick();
            if (ctx.store.state.showView) ctx.view.renderImmediately();
            await ctx.routines.changePosition(${JSON.stringify(position)});
            return true;
          })()
        `)
        .catch(() => {});
    }
    return info;
  }

  async setLayout(source, split, previews = []) {
    if (!this.ready || !this.currentFile || !this.isMarkdown) return;
    const normPath = this.currentFile.replaceAll('\\', '/');
    const normPreviews = previews.map((p) => ({ ...p, path: p.path.replaceAll('\\', '/') }));
    await this.view.webContents.executeJavaScript(`
      window.__pmasterSetDocumentLayout(${JSON.stringify(Boolean(source))}, ${JSON.stringify(Boolean(split))}, ${JSON.stringify(normPreviews)}, ${JSON.stringify(normPath)});
      true;
    `);
    this.editingSource = Boolean(source);
    this.editMode = Boolean(split);
  }

  async getScrollTop() {
    if (!this.ready || !this.isMarkdown) return 0;
    try {
      return (await this.view.webContents.executeJavaScript('window.ctx?.view?.getScrollTop?.() || 0')) || 0;
    } catch {
      return 0;
    }
  }

  async setScrollTop(y) {
    if (!this.ready || !this.isMarkdown || !(y > 0)) return;
    await this.view.webContents
      .executeJavaScript(`
        (async () => {
          const ctx = window.ctx;
          await ctx.lib.vue.nextTick();
          await ctx.action.getActionHandler('view.render-immediately')();
          await ctx.view.scrollTopTo(${Number(y)});
          return true;
        })()
      `)
      .catch(() => {});
  }

  async ensureSaved() {
    if (!this.ready || !this.view || this.view.webContents.isDestroyed()) return;
    await this.view.webContents.executeJavaScript('window.ctx.doc.ensureCurrentFileSaved()');
  }

  async isSaved() {
    if (!this.ready || !this.view || this.view.webContents.isDestroyed()) return true;
    try {
      return Boolean(await this.view.webContents.executeJavaScript('!!window.ctx?.store?.getters?.isSaved?.value'));
    } catch {
      return true;
    }
  }

  async saveBackgroundEdit() {
    if (!this.ready || !this.currentFile) return;
    const ok = await this.view.webContents.executeJavaScript(`
      (async () => {
        const ctx = window.ctx, doc = ctx?.store?.state?.currentFile;
        const same = (a, b) => String(a || '').replaceAll('\\\\', '/').toLowerCase() === String(b || '').replaceAll('\\\\', '/').toLowerCase();
        if (!same(doc?.absolutePath, ${JSON.stringify(this.currentFile)}) || !doc.status || ctx.doc.isEncrypted(doc)) return false;
        const model = ctx.editor.getEditor()?.getModel();
        if (!model || model.uri.toString() !== ctx.doc.toUri(doc)) return false;
        await ctx.lib.vue.nextTick();
        if (!ctx.store.getters.isSaved.value) await ctx.doc.saveDoc(doc, ctx.store.state.currentContent);
        return !!ctx.store.getters.isSaved.value;
      })()
    `);
    if (!ok) throw new Error(`「${path.basename(this.currentFile)}」已修改，需回到该标签保存。`);
  }

  async pickPreview(x, y) {
    if (!this.ready) return;
    await this.view.webContents
      .executeJavaScript(`window.__pmasterPluginSelection?.pick?.(${Number(x)}, ${Number(y)}); true;`)
      .catch(() => {});
  }

  async getSource() {
    if (!this.ready || !this.currentFile) throw new Error('未打开 Markdown 笔记。');
    const text = await this.view.webContents.executeJavaScript(`
      (() => {
        const ctx = window.ctx, state = ctx?.store?.state, doc = state?.currentFile;
        const same = (a, b) => String(a || '').replaceAll('\\\\', '/').toLowerCase() === String(b || '').replaceAll('\\\\', '/').toLowerCase();
        if (!doc?.status || !same(doc.absolutePath, ${JSON.stringify(this.currentFile)}) || !ctx.doc.isMarkdownFile(doc) || !ctx.editor.isDefault()) return null;
        const model = ctx.editor.getEditor()?.getModel();
        if (!model || model.isDisposed()) return null;
        return model.getValue().replace(/\\r\\n?/g, '\\n');
      })()
    `);
    if (typeof text !== 'string') throw new Error('无法读取当前 Markdown 源码。');
    return text;
  }

  async locate(expected, from, to, select) {
    if (!this.ready || !this.currentFile) return false;
    return Boolean(
      await this.view.webContents.executeJavaScript(`
        (() => {
          ${YN_PLUGIN_SELECTION_JS}
          const ctx = window.ctx, state = ctx?.store?.state, doc = state?.currentFile;
          if (!doc?.status || !__pwSamePath(doc.absolutePath, ${JSON.stringify(this.currentFile)}) || !ctx.doc.isMarkdownFile(doc) || !ctx.editor.isDefault()) return false;
          const editor = ctx.editor.getEditor(), model = editor?.getModel(), monaco = ctx.editor.getMonaco();
          if (!model || model.isDisposed() || !state.showEditor || state.inComposition) return false;
          const content = model.getValue().replace(/\\r\\n?/g, '\\n');
          const expected = ${JSON.stringify(expected)};
          const from = ${Number(from)}, to = ${Number(to)};
          if (content !== expected || from < 0 || to <= from || to > content.length) return false;
          const pos = (off) => model.getPositionAt(off + (model.getEOL().length - 1) * (content.slice(0, off).match(/\\n/g)?.length ?? 0));
          const a = pos(from), b = pos(to);
          const target = new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column);
          const tracker = __pwEnsureTracker(ctx, editor, monaco);
          tracker.locate(target, ${Boolean(select)});
          return true;
        })()
      `),
    );
  }

  async snapshot() {
    if (!this.ready || !this.currentFile || !this.isMarkdown) return null;
    return this.view.webContents.executeJavaScript(`
      (() => {
        ${YN_PLUGIN_SELECTION_JS}
        const ctx = window.ctx, state = ctx?.store?.state, doc = state?.currentFile;
        if (!doc?.status || !__pwSamePath(doc.absolutePath, ${JSON.stringify(this.currentFile)}) || !ctx.doc.isMarkdownFile(doc) || !ctx.editor.isDefault()) return null;
        const editor = ctx.editor.getEditor(), model = editor?.getModel(), monaco = ctx.editor.getMonaco();
        if (!model || model.isDisposed() || model.uri.toString() !== ctx.doc.toUri(doc)) return null;
        const writable = !ctx.args.FLAG_READONLY && doc.writeable !== false && !editor.getOption(monaco.editor.EditorOption.readOnly) && !state.inComposition;
        const content = model.getValue();
        const selection = __pwCurrentSelection(ctx, state, editor, model, monaco);
        const range = selection?.range;
        const sourceOffset = (pos) => model.getOffsetAt(pos) - ((model.getEOL?.().length ?? 1) - 1) * (pos.lineNumber - 1);
        const whole = writable && content.length <= pluginEditLimit ? __pwEditRange(ctx, state, editor, model, monaco, 'document') : null;
        const cursor = writable ? __pwEditRange(ctx, state, editor, model, monaco, 'cursor', selection) : null;
        const position = cursor?.range.getStartPosition();
        return {
          text: content.length > pluginEditLimit ? content.slice(0, pluginEditLimit) + '\\n[正文在这里截断]' : content,
          canEditDocument: !!whole,
          ...(whole ? { documentRevision: __pwRevision(model, whole) } : {}),
          canEditCursor: !!cursor,
          ...(cursor ? { cursorRevision: __pwRevision(model, cursor), cursor: { line: position.lineNumber, column: position.column } } : {}),
          ...(selection ? {
            selection: selection.text.slice(0, pluginEditLimit),
            selectionSource: selection.kind,
            previewUnmapped: selection.kind === 'preview' && !range,
            editableSelection: !!range && selection.text.length <= pluginEditLimit && writable,
            ...(range ? { selectionFrom: sourceOffset(range.getStartPosition()), selectionTo: sourceOffset(range.getEndPosition()) } : {}),
            selectionRevision: range ? __pwRevision(model, selection) : null,
          } : {}),
        };
      })()
    `);
  }

  invalidate(owner) {
    const edit = this.captures.get(owner);
    if (!edit) return;
    this.captures.delete(owner);
    if (edit.pinned && this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents
        .executeJavaScript(`window.__pwTurns?.get(${JSON.stringify(edit.token)})?.dispose?.(); true;`)
        .catch(() => {});
    }
  }

  invalidateAll(keepingTurns = false) {
    for (const [owner, edit] of [...this.captures.entries()]) {
      if (!keepingTurns || !edit.pinned) this.invalidate(owner);
    }
  }

  async capture(scope, owner, pinned = false) {
    this.invalidate(owner);
    const token = randomUUID();
    const res = await this.view.webContents.executeJavaScript(`
      (() => {
        ${YN_PLUGIN_SELECTION_JS}
        const scope = ${JSON.stringify(scope)};
        const pin = ${JSON.stringify(pinned ? token : '')};
        const ctx = window.ctx, state = ctx?.store?.state, doc = state?.currentFile;
        if (!doc?.status || !__pwSamePath(doc.absolutePath, ${JSON.stringify(this.currentFile)}) || !ctx.doc.isMarkdownFile(doc) || !ctx.editor.isDefault()) {
          return { error: '当前文档无法通过插件修改。' };
        }
        if (scope === 'script' && !state.showEditor) return { error: '请切换到源码或编辑模式，再使用格式脚本。' };
        const editor = ctx.editor.getEditor(), model = editor?.getModel(), monaco = ctx.editor.getMonaco();
        if (!model || model.isDisposed() || model.uri.toString() !== ctx.doc.toUri(doc)) {
          return { error: '编辑器正在切换，请稍后再试。' };
        }
        const writable = !ctx.args.FLAG_READONLY && doc.writeable !== false && !editor.getOption(monaco.editor.EditorOption.readOnly);
        if (!writable) return { error: '当前笔记为只读。' };
        if (state.inComposition) return { error: '请先完成输入法组字。' };
        const selection = __pwEditRange(ctx, state, editor, model, monaco, scope);
        const range = selection?.range;
        if (!range) {
          const errors = {
            cursor: '请在源码中放置光标，或选中一段可定位的预览文字。',
            selection: '请选中一段可定位的正文。复杂预览选区可在源码中重新选择。',
            script: '请在源码中放置一个光标或选择一段文字。',
          };
          return { error: errors[scope] ?? '无法定位当前正文。' };
        }
        const kind = selection.kind;
        const start = model.getOffsetAt(range.getStartPosition());
        const end = model.getOffsetAt(range.getEndPosition());
        if (scope !== 'script' && end - start > pluginEditLimit) return { error: '编辑范围过长，请缩小后重试。' };
        let position;
        if (scope === 'cursor' || scope === 'selection') {
          const { lineNumber: line, column } = range.getStartPosition();
          const content = model.getValue();
          position = { line, column, before: content.slice(Math.max(0, start - 500), start), after: content.slice(end, end + 500) };
        }
        if (pin) {
          const edits = (window.__pwTurns ??= new Map());
          const edit = { model, kind, start, end, invalid: false };
          const listener = model.onDidChangeContent((ev) => {
            if (edit.invalid) return;
            let delta = 0;
            for (const ch of ev.changes) {
              const f = ch.rangeOffset, t = f + ch.rangeLength;
              if (ev.isFlush || scope === 'document' || (scope === 'cursor' && f <= edit.start && t >= edit.start)) edit.invalid = true;
              else if (t <= edit.start) delta += ch.text.length - ch.rangeLength;
              else if (f < edit.end) edit.invalid = true;
            }
            edit.start += delta;
            edit.end += delta;
          });
          edit.dispose = () => { listener.dispose(); edits.delete(pin); };
          edits.set(pin, edit);
        }
        return {
          modelID: model.id,
          version: model.getVersionId(),
          start,
          end,
          kind,
          text: model.getValueInRange(range),
          revision: __pwRevision(model, selection),
          ...(position ? { position } : {}),
        };
      })()
    `);
    if (!res || res.error) throw new Error(res?.error || '无法取得当前的 Markdown 编辑范围。');
    this.captures.set(owner, {
      token,
      pinned,
      path: this.currentFile,
      modelID: res.modelID,
      version: res.version,
      start: res.start,
      end: res.end,
      text: res.text,
      scope,
      kind: res.kind,
    });
    return {
      text: res.text,
      token,
      file: this.currentFile,
      revision: res.revision,
      position: res.position,
    };
  }

  async replace(owner, token, replacement, patch = null) {
    const sel = this.captures.get(owner);
    if (!sel || sel.token !== token || !sameFile(sel.path, this.currentFile)) {
      throw new Error('编辑目标已变化，请重新选择目标内容。');
    }
    this.captures.delete(owner);
    try {
      let diskHash = '';
      if (sel.scope !== 'script') {
        const disk = await this.view.webContents.executeJavaScript(`
          (async () => {
            const doc = window.ctx?.store?.state?.currentFile;
            const same = (a, b) => String(a || '').replaceAll('\\\\', '/').toLowerCase() === String(b || '').replaceAll('\\\\', '/').toLowerCase();
            if (!same(doc?.absolutePath, ${JSON.stringify(this.currentFile)})) return { error: '编辑目标已变化。' };
            try {
              const r = await window.ctx.api.readFile({ repo: doc.repo, path: doc.path });
              if (r?.writeable === true && r.hash) return { hash: r.hash };
            } catch {
              return { error: '无法核对磁盘上的笔记，请确认文件仍然存在。' };
            }
            return { error: '磁盘上的笔记无法写入。' };
          })()
        `);
        if (!disk || disk.error) throw new Error(disk?.error || '未能核对磁盘上的笔记。');
        diskHash = disk.hash;
      }

      const res = await this.view.webContents.executeJavaScript(`
        (() => {
          ${YN_PLUGIN_SELECTION_JS}
          const scope = ${JSON.stringify(sel.scope)};
          const turnID = ${JSON.stringify(sel.pinned ? token : '')};
          const diskHash = ${JSON.stringify(diskHash)};
          const modelID = ${JSON.stringify(sel.modelID)};
          const version = ${Number(sel.version)};
          const capturedStart = ${Number(sel.start)};
          const capturedEnd = ${Number(sel.end)};
          const capturedKind = ${JSON.stringify(sel.kind)};
          const original = ${JSON.stringify(sel.text)};
          const replacement = ${JSON.stringify(replacement)};
          const edit = ${JSON.stringify(patch || {})};

          const ctx = window.ctx, state = ctx?.store?.state, doc = state?.currentFile;
          if (!doc?.status || !__pwSamePath(doc.absolutePath, ${JSON.stringify(this.currentFile)}) || !ctx.doc.isMarkdownFile(doc) || !ctx.editor.isDefault()) {
            return { error: '当前文档无法通过插件修改。' };
          }
          const editor = ctx.editor.getEditor(), model = editor?.getModel(), monaco = ctx.editor.getMonaco();
          if (!model || model.isDisposed()) return { error: '编辑器正在切换。' };
          if (state.inComposition) return { error: '请先完成输入法组字。' };
          if (scope !== 'script' && diskHash !== doc.contentHash) {
            return { error: '磁盘上的笔记已变化或无法写入，请重新载入笔记。' };
          }
          let selection;
          if (turnID) {
            const tracked = window.__pwTurns?.get(turnID);
            if (!tracked || tracked.invalid || tracked.model !== model || tracked.end > model.getValueLength()) {
              return { error: '原编辑范围已变化，请核对后重发。' };
            }
            const a = model.getPositionAt(tracked.start), b = model.getPositionAt(tracked.end);
            selection = { kind: tracked.kind, range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column) };
          } else {
            selection = __pwEditRange(ctx, state, editor, model, monaco, scope);
          }
          const range = selection?.range;
          if (!range) return { error: '无法定位当前正文。' };
          const start = model.getOffsetAt(range.getStartPosition());
          const end = model.getOffsetAt(range.getEndPosition());
          if (model.id !== modelID || selection.kind !== capturedKind ||
              (!turnID && (model.getVersionId() !== version || start !== capturedStart || end !== capturedEnd)) ||
              model.getValueInRange(range) !== original) {
            return { error: '正文、选区或光标已变化，请重新选择编辑范围。' };
          }
          let text = replacement.replace(/\\r\\n|\\r|\\n/g, model.getEOL());
          if (text === original) return { applied: true };
          let changed = range;
          if (edit.old && scope === 'document') {
            const from = original.indexOf(edit.old), to = from + edit.old.length;
            const insert = edit.new.replace(/\\r\\n|\\r|\\n/g, model.getEOL());
            if (from < 0 || from !== original.lastIndexOf(edit.old) ||
                original.slice(0, from) + insert + original.slice(to) !== text) {
              return { error: '原文未找到或不唯一，请重新读取。' };
            }
            const a = model.getPositionAt(from), b = model.getPositionAt(to);
            changed = new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column);
            if (model.getValueInRange(changed) !== edit.old) return { error: '不能在换行符中间替换。' };
            text = insert;
          }
          editor.pushUndoStop();
          const applied = editor.executeEdits('pmaster-notes-plugin', [{ range: changed, text }], turnID ? undefined : () => {
            const first = model.getPositionAt(start === end || scope === 'document' ? start + text.length : start);
            const last = model.getPositionAt(start + text.length);
            return [new monaco.Selection(first.lineNumber, first.column, last.lineNumber, last.column)];
          });
          editor.pushUndoStop();
          if (applied && scope === 'script') editor.focus();
          return applied ? { applied: true } : { error: '无法应用这次修改。' };
        })()
      `);
      if (!res || res.error) throw new Error(res?.error || '无法应用这次修改。');
    } finally {
      if (sel.pinned) {
        this.view.webContents
          .executeJavaScript(`window.__pwTurns?.get(${JSON.stringify(token)})?.dispose?.(); true;`)
          .catch(() => {});
      }
    }
  }

  async closeDocTab(filePath) {
    if (!this.ready || !this.view || this.view.webContents.isDestroyed()) return;
    await this.view.webContents
      .executeJavaScript(`
        (() => {
          const ctx = window.ctx;
          const same = (a, b) => String(a || '').replaceAll('\\\\', '/').toLowerCase() === String(b || '').replaceAll('\\\\', '/').toLowerCase();
          const tab = ctx?.store?.state?.tabs?.find(t => same(t.payload?.file?.absolutePath, ${JSON.stringify(filePath)}));
          if (tab) ctx.action.getActionHandler('file-tabs.close-tabs')([tab.key]);
          return true;
        })()
      `)
      .catch(() => {});
  }

  async applyPlacement(placement, boardOrigin) {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    if (!placement) {
      this.view.setVisible(false);
      return;
    }
    this.view.setBounds({
      x: Math.round(boardOrigin.x + placement.frame.x),
      y: Math.round(boardOrigin.y + placement.frame.y),
      width: Math.max(0, Math.round(placement.frame.width)),
      height: Math.max(0, Math.round(placement.frame.height)),
    });
    this.view.setVisible(true);
    const p = placement.preview
      ? [
          placement.preview.x - placement.frame.x,
          placement.preview.y - placement.frame.y,
          placement.preview.width,
          placement.preview.height,
        ]
      : [0, 0, 0, 0];
    const s = placement.source
      ? [
          placement.source.x - placement.frame.x,
          placement.source.y - placement.frame.y,
          placement.source.width,
          placement.source.height,
        ]
      : [0, 0, 0, 0];
    await this.view.webContents.executeJavaScript(
      `${BOARD_POSITION_JS}(${JSON.stringify({
        board: Boolean(placement.preview),
        split: Boolean(placement.source),
        multiple: Boolean(placement.multiple),
        p,
        s,
      })})`,
    );
  }

  destroy() {
    ipcMain.removeListener('yn-message', this._ipcMsg);
    ipcMain.removeListener('board-passthrough', this._ipcPass);
    if (this.view) {
      try {
        this.win.contentView.removeChildView(this.view);
      } catch {}
      try {
        this.view.webContents.close();
      } catch {}
      this.view = null;
    }
  }
}

class PageWorkspaceController {
  constructor({ win, profileDir, onStateChange, onPassthroughMouse, onOpenLinkedFile }) {
    this.win = win;
    this.profileDir = profileDir;
    this.onStateChange = onStateChange;
    this.onPassthroughMouse = onPassthroughMouse;
    this.onOpenLinkedFile = onOpenLinkedFile;

    this.tabs = []; // [{ file, name, html, supportsPreview, id }]
    this.activeFile = null;
    this.layout = new DocumentPreviewLayout();
    this.editMode = false;
    this.editingSource = false;
    this.sourceWidth = null;
    this.sourceModes = new Map();
    this.scrollPositions = new Map();

    this.htmlPages = new Map(); // normKey -> HtmlPageView
    this.ynRenderers = []; // YankNoteRenderer[]
    this.toolWindows = new Map(); // 'market' | 'settings' -> BrowserWindow
    this.marketNeedsReload = false;

    this.boardRect = { x: 0, y: 0, width: 0, height: 0 };
    this.overlayHidden = false;
    this.turns = new Map(); // owner -> { token, file }
    this.agentTurns = new Map(); // token -> { owner, generation }
    this._queue = Promise.resolve();
  }

  _key(filePath) {
    return normSlashLower(path.resolve(filePath));
  }

  _enqueue(fn) {
    const next = this._queue.then(fn);
    this._queue = next.catch(() => {});
    return next;
  }

  get activeTab() {
    return this.tabs.find((t) => sameFile(t.file, this.activeFile)) || null;
  }

  get showsPreviews() {
    const tab = this.activeTab;
    return Boolean(tab?.supportsPreview && (this.editMode || !this.editingSource));
  }

  _rendererFor(filePath) {
    if (!filePath) return null;
    return this.ynRenderers.find((r) => sameFile(r.currentFile, filePath)) || null;
  }

  _htmlFor(filePath) {
    if (!filePath) return null;
    return this.htmlPages.get(this._key(filePath)) || null;
  }

  _reserved(filePath) {
    for (const t of this.turns.values()) {
      if (sameFile(t.file, filePath)) return true;
    }
    return false;
  }

  publicState() {
    const active = this.activeTab;
    const activeHtml = active?.html ? this._htmlFor(active.file) : null;
    return {
      tabs: this.tabs.map((t) => ({
        id: t.id,
        file: t.file,
        name: t.name,
        html: t.html,
        supportsPreview: t.supportsPreview,
        dirty: t.html ? Boolean(this._htmlFor(t.file)?.dirty) : false,
      })),
      activeFile: this.activeFile,
      layout: this.layout.toJSON(),
      preset: this.layout.preset,
      previewFiles: this.layout.files,
      editMode: this.editMode,
      editingSource: this.editingSource,
      showsPreviews: this.showsPreviews,
      sourceWidth: this.sourceWidth,
      dirty: activeHtml ? activeHtml.dirty : false,
      extensionManagerVisible: this.toolWindows.has('market'),
    };
  }

  _emitChange() {
    this.onStateChange?.(this.publicState());
  }

  _bindEditorShortcuts(holder) {
    // Keyboard events in a child view never reach the host's keydown listener.
    holder.view.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !input.control || input.alt || input.shift || input.meta || input.isComposing) {
        return;
      }
      const key = input.key.toLowerCase();
      if (key === 'e' && this.activeTab?.supportsPreview) {
        event.preventDefault();
        if (!input.isAutoRepeat) {
          this.setEditMode(!this.editMode).catch((err) => dialog.showErrorBox('切换编辑模式失败', err.message));
        }
      } else if (key === 's' && holder instanceof HtmlPageView) {
        // Monaco already handles Ctrl+S for Markdown.
        event.preventDefault();
        if (!input.isAutoRepeat) {
          holder.save().catch((err) => dialog.showErrorBox('保存失败', err.message));
        }
      }
    });
  }

  async _loadFileView(filePath, keepingSet, position = null) {
    const resolved = path.resolve(filePath);
    if (isHtmlPath(resolved)) {
      const k = this._key(resolved);
      let page = this.htmlPages.get(k);
      if (!page || (!page.dirty && !page.matchesDisk)) {
        if (page) page.destroy();
        page = new HtmlPageView({
          file: resolved,
          win: this.win,
          onDirtyChange: () => this._emitChange(),
          onPassthrough: (f, payload) => this._handleViewPassthrough(f, payload),
        });
        await page.init();
        this._bindEditorShortcuts(page);
        this.htmlPages.set(k, page);
      }
      return {
        id: docIdForPath(resolved),
        file: resolved,
        name: path.basename(resolved),
        html: true,
        supportsPreview: true,
      };
    }

    const originUrl = await ensureNotesService(this.profileDir);
    let renderer = this._rendererFor(resolved);
    if (!renderer) {
      renderer = this.ynRenderers.find((r) => {
        if (!r.currentFile) return true;
        const inKeep = [...keepingSet].some((kFile) => sameFile(kFile, r.currentFile));
        return !inKeep && !this._reserved(r.currentFile);
      });
    }
    if (!renderer) {
      renderer = new YankNoteRenderer({
        originUrl,
        win: this.win,
        onMessage: (r, body) => this._handleYnMessage(r, body),
        onPassthrough: (f, payload) => this._handleViewPassthrough(f, payload),
      });
      this.ynRenderers.push(renderer);
    } else if (renderer.currentFile && !sameFile(renderer.currentFile, resolved)) {
      const y = await renderer.getScrollTop();
      if (y > 0) this.scrollPositions.set(this._key(renderer.currentFile), y);
    }

    const markdownPreviews = this.tabs
      .filter((t) => !t.html && t.supportsPreview)
      .map((t) => ({ path: t.file, title: t.name }));

    const previousView = renderer.view;
    const info = await renderer.openFile(resolved, {
      preferredSource: this.sourceModes.get(this._key(resolved)) || false,
      editMode: this.editMode,
      previews: this.editMode ? markdownPreviews : [],
      position,
    });
    if (renderer.view !== previousView) this._bindEditorShortcuts(renderer);

    if (!position) {
      const savedY = this.scrollPositions.get(this._key(resolved));
      if (savedY > 0) {
        this.scrollPositions.delete(this._key(resolved));
        await renderer.setScrollTop(savedY);
      }
    }

    return {
      id: docIdForPath(resolved),
      file: resolved,
      name: path.basename(resolved),
      html: false,
      supportsPreview: Boolean(info.markdown),
    };
  }

  async _releaseSpareRenderers() {
    const inUse = [...this.layout.files, this.activeFile].filter(Boolean);
    for (let i = this.ynRenderers.length - 1; i >= 1; i--) {
      const r = this.ynRenderers[i];
      if (r.currentFile && (inUse.some((f) => sameFile(f, r.currentFile)) || this._reserved(r.currentFile))) {
        continue;
      }
      if (r.currentFile) {
        const y = await r.getScrollTop();
        if (y > 0) this.scrollPositions.set(this._key(r.currentFile), y);
      }
      r.destroy();
      this.ynRenderers.splice(i, 1);
    }
  }

  async _setDocLayout(filePath, source, split) {
    const page = this._htmlFor(filePath);
    if (page) {
      if (page.sourceMode !== source || page.split !== split) {
        await page.setLayout(source, split);
      }
      return;
    }
    const r = this._rendererFor(filePath);
    if (r && r.isMarkdown) {
      const previews = split
        ? this.tabs.filter((t) => !t.html && t.supportsPreview).map((t) => ({ path: t.file, title: t.name }))
        : [];
      await r.setLayout(source, split, previews);
    }
  }

  async _applyLayoutState(nextLayout, focusTab, source = false, split = false) {
    const files = nextLayout.files;
    const keeping = new Set(files);
    if (focusTab) keeping.add(focusTab.file);

    for (const f of files) {
      if (!this._htmlFor(f) && !this._rendererFor(f)) {
        await this._loadFileView(f, keeping);
      }
    }
    for (const f of files) {
      if (!focusTab || !sameFile(f, focusTab.file)) {
        await this._setDocLayout(f, false, false);
      }
    }
    if (focusTab) {
      await this._setDocLayout(focusTab.file, source, split);
    }

    this.layout = nextLayout;
    this.activeFile = focusTab ? focusTab.file : null;
    this.editingSource = Boolean(source);
    this.editMode = Boolean(split);
    await this._releaseSpareRenderers();
    await this.syncBounds();
    this._emitChange();
  }

  async syncBounds(boardRect = null, overlayHidden = null) {
    if (boardRect) this.boardRect = boardRect;
    if (overlayHidden !== null) this.overlayHidden = Boolean(overlayHidden);

    const rect = this.boardRect;
    const allViews = [
      ...this.htmlPages.values(),
      ...this.ynRenderers,
    ];

    if (this.overlayHidden || rect.width <= 0 || rect.height <= 0 || !this.activeTab) {
      for (const item of allViews) await item.applyPlacement(null, rect);
      return;
    }

    const frames = this.layout.computeFrames(
      rect.width,
      rect.height,
      this.showsPreviews && this.editMode,
      this.sourceWidth,
    );

    const assigned = new Map();
    if (this.showsPreviews) {
      const cells = frames.board.cells;
      for (const cell of cells) {
        const f = cell.slot.file;
        if (!f) continue;
        const viewHolder = this._htmlFor(f) || this._rendererFor(f);
        if (!viewHolder) continue;
        const isActive = sameFile(f, this.activeFile);
        const sourceRect = isActive ? frames.sourceBody : null;
        assigned.set(viewHolder, {
          isActiveSplit: Boolean(sourceRect),
          frame: sourceRect ? frames.bounds : cell.body,
          preview: cell.body,
          source: sourceRect,
          multiple: cells.length > 1,
        });
      }
    } else {
      const f = this.activeFile;
      const viewHolder = this._htmlFor(f) || this._rendererFor(f);
      if (viewHolder) {
        assigned.set(viewHolder, {
          isActiveSplit: false,
          frame: frames.bounds,
          preview: null,
          source: null,
          multiple: false,
        });
      }
    }

    // Detaching a focused WebContentsView interrupts typing and IME composition.
    // Only the full-board split view needs to sit below the other previews.
    for (const [holder, placement] of assigned) {
      if (placement.isActiveSplit && holder.view && this.win.contentView.children[0] !== holder.view) {
        this.win.contentView.addChildView(holder.view, 0);
      }
    }

    for (const holder of allViews) {
      await holder.applyPlacement(assigned.get(holder) || null, rect);
    }
  }

  _handleViewPassthrough(filePath, payload) {
    if (!payload) return;
    if (payload.type === 'previewClick') {
      const frames = this.layout.computeFrames(
        this.boardRect.width,
        this.boardRect.height,
        this.showsPreviews && this.editMode,
        this.sourceWidth,
      );
      const cell = frames.board.cells.find((c) => sameFile(c.slot.file, filePath));
      if (cell) {
        this.activatePreview(filePath, { x: payload.x, y: payload.y }).catch(() => {});
      }
      return;
    }
    this.onPassthroughMouse?.(payload);
  }

  _handleYnMessage(renderer, body) {
    if (!body || typeof body !== 'object') return;
    const { action, value } = body;
    if (action === 'pluginContextChanged') {
      this._emitChange();
    } else if (action === 'openMarket') {
      this.openToolWindow('market', typeof value === 'string' ? value : null).catch(() => {});
    } else if (action === 'reload') {
      this.reloadEditor().catch(() => {});
    } else if (action === 'selectPreview' && typeof value === 'string') {
      const found = this.tabs.find((t) => sameFile(t.file, value));
      if (found) this.open(found.file, { preview: true }).catch(() => {});
    } else if ((action === 'followLinkedFile' || action === 'openLinkedFileInTab') && value?.path) {
      this.onOpenLinkedFile?.(value.path, value.position || null, action === 'openLinkedFileInTab');
    }
  }

  open(filePath, { addingPreview = false, target = null, edge = null, preview = false, position = null } = {}) {
    return this._enqueue(async () => {
      const resolved = path.resolve(filePath);
      if (
        sameFile(this.activeFile, resolved) &&
        (this._htmlFor(resolved) || this._rendererFor(resolved)) &&
        !target &&
        !addingPreview &&
        !preview &&
        !position
      ) {
        await this.syncBounds();
        return this.publicState();
      }

      const outgoing = this.activeFile;
      if (outgoing && !sameFile(outgoing, resolved)) {
        await this.ensureCurrentSaved();
      }

      const next = this.layout.clone();
      next.place(resolved, {
        replacing: outgoing,
        target,
        edge,
        adding: addingPreview,
      });

      const keeping = new Set(next.files);
      if (!isHtmlPath(resolved) && !isMarkdownPath(resolved)) {
        for (const f of this.layout.files) keeping.add(f);
      }

      const tab = await this._loadFileView(resolved, keeping, position);
      const existingIdx = this.tabs.findIndex((t) => sameFile(t.file, resolved));
      if (existingIdx >= 0) this.tabs[existingIdx] = tab;
      else this.tabs.push(tab);

      const finalLayout = tab.supportsPreview ? next : this.layout.clone();
      const split = this.editMode && tab.supportsPreview;
      const source =
        !tab.supportsPreview ||
        (!preview && !addingPreview && !split && finalLayout.slots.length <= 1 && Boolean(this.sourceModes.get(this._key(resolved))));

      await this._applyLayoutState(finalLayout, tab, source, split);
      return this.publicState();
    });
  }

  arrange(presetChoice) {
    return this._enqueue(async () => {
      const candidates = this.tabs.filter((t) => t.supportsPreview);
      const focus = this.activeTab?.supportsPreview ? this.activeTab : candidates[0];
      if (!focus) return this.publicState();
      if (!sameFile(focus.file, this.activeFile)) await this.ensureCurrentSaved();
      const next = this.layout.clone();
      if (!presetChoice || presetChoice === 'single') {
        next.setSingle(focus.file);
      } else {
        next.arrange(presetChoice, focus.file, candidates.map((c) => c.file));
      }
      await this._applyLayoutState(next, focus, false, this.editMode);
      return this.publicState();
    });
  }

  showPreview(filePath, slot = null, edge = null) {
    return this.open(filePath, { addingPreview: true, target: slot, edge, preview: true });
  }

  async resizeDivider(dividerSnapshot, delta) {
    this.layout.resize(dividerSnapshot, delta);
    await this.syncBounds();
    this._emitChange();
  }

  async resetDivider(nodeId) {
    this.layout.reset(nodeId);
    await this.syncBounds();
    this._emitChange();
  }

  async setSourceWidth(width) {
    this.sourceWidth = width;
    await this.syncBounds();
    this._emitChange();
  }

  activatePreview(filePath, point = null) {
    return this._enqueue(async () => {
      const resolved = path.resolve(filePath);
      if (!this.layout.files.some((f) => sameFile(f, resolved))) return this.publicState();
      if (point) {
        const html = this._htmlFor(resolved);
        const yn = this._rendererFor(resolved);
        if (html) await html.pickPreview(point.x, point.y);
        else if (yn) await yn.pickPreview(point.x, point.y);
      }
      if (!sameFile(this.activeFile, resolved)) {
        await this.ensureCurrentSaved();
        const tab = this.tabs.find((t) => sameFile(t.file, resolved));
        if (tab) {
          await this._applyLayoutState(this.layout, tab, false, this.editMode && tab.supportsPreview);
        }
      } else {
        this._emitChange();
      }
      return this.publicState();
    });
  }

  closePreview(slotId) {
    return this._enqueue(async () => {
      const removed = this.layout.slots.find((s) => s.id === slotId);
      if (!removed) return this.publicState();
      const next = this.layout.clone();
      next.remove(slotId);
      if (this.tabs.length > 0) next.keepDropTarget();
      let focus = this.activeTab;
      if (removed.file && sameFile(removed.file, this.activeFile)) {
        await this.ensureCurrentSaved();
        const nextFile = next.files[0];
        focus = nextFile ? this.tabs.find((t) => sameFile(t.file, nextFile)) || null : null;
      }
      await this._applyLayoutState(next, focus, false, this.editMode && Boolean(focus?.supportsPreview));
      return this.publicState();
    });
  }

  closeTab(filePath) {
    return this._enqueue(async () => {
      const idx = this.tabs.findIndex((t) => sameFile(t.file, filePath));
      if (idx < 0) return this.publicState();
      const closing = this.tabs[idx];
      const isCurrent = sameFile(closing.file, this.activeFile);
      if (isCurrent) await this.ensureCurrentSaved();
      else await this._htmlFor(closing.file)?.save();

      const next = this.layout.clone();
      for (const s of next.slots) {
        if (s.file && sameFile(s.file, closing.file)) next.remove(s.id);
      }

      const remaining = this.tabs.filter((_, i) => i !== idx);
      let focus = this.activeTab;
      if (isCurrent) {
        const nextPreviewFile = next.files[0];
        focus = nextPreviewFile ? remaining.find((t) => sameFile(t.file, nextPreviewFile)) || null : null;
        if (!focus && remaining.length > 0) {
          const candidate = remaining[Math.min(idx, remaining.length - 1)];
          focus = await this._loadFileView(candidate.file, new Set(next.files));
          if (focus.supportsPreview) next.place(focus.file);
        }
      }

      if (!this._reserved(closing.file)) {
        const html = this._htmlFor(closing.file);
        if (html) {
          html.destroy();
          this.htmlPages.delete(this._key(closing.file));
        }
        for (const r of this.ynRenderers) {
          await r.closeDocTab(closing.file);
          if (sameFile(r.currentFile, closing.file)) r.currentFile = null;
        }
      }

      this.tabs = remaining;
      this.scrollPositions.delete(this._key(closing.file));
      this.sourceModes.delete(this._key(closing.file));
      const finalLayout = remaining.length === 0 ? new DocumentPreviewLayout() : next;
      await this._applyLayoutState(
        finalLayout,
        focus,
        isCurrent ? focus?.supportsPreview === false : this.editingSource,
        this.editMode && Boolean(focus?.supportsPreview),
      );
      return this.publicState();
    });
  }

  showSource(source) {
    return this._enqueue(async () => {
      const tab = this.activeTab;
      if (!tab || !tab.supportsPreview || this.editMode) return this.publicState();
      await this._setDocLayout(tab.file, Boolean(source), false);
      this.sourceModes.set(this._key(tab.file), Boolean(source));
      this.editingSource = Boolean(source);
      await this.syncBounds();
      this._emitChange();
      return this.publicState();
    });
  }

  setEditMode(enabled) {
    return this._enqueue(async () => {
      const tab = this.activeTab;
      if (!tab || !tab.supportsPreview) return this.publicState();
      const source = !enabled && this.layout.slots.length === 1 && Boolean(this.sourceModes.get(this._key(tab.file)));
      await this._setDocLayout(tab.file, source, Boolean(enabled));
      this.editingSource = source;
      this.editMode = Boolean(enabled);
      await this.syncBounds();
      this._emitChange();
      return this.publicState();
    });
  }

  reloadHtml() {
    return this._enqueue(async () => {
      const tab = this.activeTab;
      if (!tab?.html) return this.publicState();
      const k = this._key(tab.file);
      const old = this.htmlPages.get(k);
      if (old) {
        old.destroy();
        this.htmlPages.delete(k);
      }
      const fresh = new HtmlPageView({
        file: tab.file,
        win: this.win,
        onDirtyChange: () => this._emitChange(),
        onPassthrough: (f, payload) => this._handleViewPassthrough(f, payload),
      });
      await fresh.init();
      this._bindEditorShortcuts(fresh);
      await fresh.setLayout(this.editingSource, this.editMode);
      this.htmlPages.set(k, fresh);
      await this.syncBounds();
      this._emitChange();
      return this.publicState();
    });
  }

  reloadEditor() {
    return this._enqueue(async () => {
      await this.ensureCurrentSaved();
      const active = this.activeFile;
      for (const r of this.ynRenderers) r.destroy();
      this.ynRenderers = [];
      if (active) {
        const keeping = new Set(this.layout.files);
        keeping.add(active);
        for (const f of this.layout.files) {
          if (!isHtmlPath(f)) await this._loadFileView(f, keeping);
        }
        if (!isHtmlPath(active) && !this._rendererFor(active)) {
          await this._loadFileView(active, keeping);
        }
        const tab = this.activeTab;
        if (tab) await this._applyLayoutState(this.layout, tab, this.editingSource, this.editMode);
      }
      this.marketNeedsReload = false;
      this._emitChange();
      return this.publicState();
    });
  }

  async openToolWindow(pane, extensionID = null) {
    const originUrl = await ensureNotesService(this.profileDir);
    if (this.toolWindows.has(pane)) {
      const existing = this.toolWindows.get(pane);
      if (!existing.isDestroyed()) {
        existing.focus();
        if (pane === 'market' && extensionID) {
          await existing.webContents.executeJavaScript(
            `window.ctx?.showExtensionManager?.(${JSON.stringify(extensionID)}); true;`,
          );
        }
        return;
      }
      this.toolWindows.delete(pane);
    }

    const isMarket = pane === 'market';
    const toolWin = new BrowserWindow({
      width: isMarket ? 960 : 860,
      height: isMarket ? 700 : 655,
      minWidth: isMarket ? 640 : 590,
      minHeight: isMarket ? 470 : 450,
      title: isMarket ? 'Yank Note 扩展市场' : 'Yank Note 设置',
      parent: this.win,
      icon: path.resolve(__dirname, '../Resources/AppIcon.png'),
      webPreferences: {
        preload: path.join(__dirname, 'yn-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
      },
    });
    toolWin.setMenuBarVisibility(false);
    this.toolWindows.set(pane, toolWin);
    this._emitChange();

    const msgHandler = (e, body) => {
      if (e.sender !== toolWin.webContents) return;
      if (pane === 'settings') {
        if (body?.action === 'settingsClosed') toolWin.close();
        if (body?.action === 'reload') {
          toolWin.close();
          this.reloadEditor().catch(() => {});
        }
      } else if (pane === 'market') {
        if (body?.action === 'marketVisible' && body.value === false) toolWin.close();
        if (body?.action === 'marketChanged') this.marketNeedsReload = true;
        if (body?.action === 'reload') this.reloadEditor().catch(() => {});
      }
    };
    ipcMain.on('yn-message', msgHandler);

    toolWin.on('closed', () => {
      ipcMain.removeListener('yn-message', msgHandler);
      this.toolWindows.delete(pane);
      if (pane === 'settings') {
        for (const r of this.ynRenderers) {
          r.view?.webContents.executeJavaScript('window.ctx?.setting?.fetchSettings?.(); true;').catch(() => {});
        }
      }
      this._emitChange();
    });

    const u = new URL(originUrl);
    u.searchParams.set('pmaster', '1');
    u.searchParams.set('init-repo', '__root__' + (path.parse(process.cwd()).root || 'C:\\'));
    u.searchParams.set('newapp3-pane', pane);
    await toolWin.loadURL(u.toString());
    await toolWin.webContents.executeJavaScript(YN_EMBEDDED_APPEARANCE_JS);

    for (let i = 0; i < 150; i++) {
      if (toolWin.isDestroyed()) return;
      const ok = await toolWin.webContents.executeJavaScript('window.__pmasterReady === true');
      if (ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (toolWin.isDestroyed()) return;

    if (isMarket) {
      await toolWin.webContents.executeJavaScript(`
        window.ctx.action.getActionHandler('extension.market-reload-state')(${Boolean(this.marketNeedsReload)});
        window.ctx.showExtensionManager(${extensionID ? JSON.stringify(extensionID) : 'undefined'});
        true;
      `);
    } else {
      await toolWin.webContents.executeJavaScript(`
        (() => {
          const ctx = window.ctx;
          ctx.setting.showSettingPanel();
          ctx.store.watch(() => ctx.store.state.showSetting, (visible) => {
            if (!visible) window.__newApp3Report('settingsClosed');
          });
          return true;
        })()
      `);
    }
  }

  async ensureCurrentSaved() {
    if (!this.activeFile) return;
    const html = this._htmlFor(this.activeFile);
    if (html) await html.save();
    else await this._rendererFor(this.activeFile)?.ensureSaved();
  }

  async flushAllSaves() {
    for (const page of this.htmlPages.values()) await page.save();
    for (const r of this.ynRenderers) await r.ensureSaved();
  }

  async activeDocumentSnapshot() {
    if (!this.activeFile) return null;
    const html = this._htmlFor(this.activeFile);
    if (html) {
      const snap = await html.snapshot();
      return snap ? { file: this.activeFile, ...snap } : null;
    }
    const yn = this._rendererFor(this.activeFile);
    if (yn) {
      const snap = await yn.snapshot();
      return snap ? { file: this.activeFile, ...snap } : null;
    }
    return null;
  }

  async workspaceSnapshot(filePath) {
    if (sameFile(this.activeFile, filePath)) return this.activeDocumentSnapshot();
    const inPreview = this.layout.files.some((f) => sameFile(f, filePath));
    if (!inPreview && !this._reserved(filePath) && !this._rendererFor(filePath)) return null;
    const html = this._htmlFor(filePath);
    if (html) {
      if (!html.dirty && !html.matchesDisk) return null;
      const snap = await html.snapshot();
      return snap ? { file: path.resolve(filePath), ...snap } : null;
    }
    const yn = this._rendererFor(filePath);
    if (yn && !yn.encrypted) {
      const snap = await yn.snapshot();
      return snap ? { file: path.resolve(filePath), ...snap } : null;
    }
    return null;
  }

  async agentSource(filePath) {
    if (!sameFile(this.activeFile, filePath)) throw new Error('非当前活动文档。');
    const html = this._htmlFor(filePath);
    if (html) return html.getSource();
    const yn = this._rendererFor(filePath);
    if (yn) return yn.getSource();
    throw new Error('未找到编辑器实例。');
  }

  async locateSource(filePath, expected, from, to, select) {
    if (!sameFile(this.activeFile, filePath)) return false;
    if (!this.editMode && !this.editingSource) {
      await this.setEditMode(true);
    }
    const html = this._htmlFor(filePath);
    if (html) return html.locate(expected, from, to, select);
    const yn = this._rendererFor(filePath);
    if (yn) return yn.locate(expected, from, to, select);
    return false;
  }

  async captureSelection(scope, owner, keepForTurn = false) {
    return this._enqueue(async () => {
      if (!this.activeFile) throw new Error('请先打开一篇文档。');
      this.invalidateSelection(owner);
      const pinned = Boolean(keepForTurn && scope !== 'script');
      const html = this._htmlFor(this.activeFile);
      let target;
      if (html) {
        if (scope === 'script') throw new Error('请选择 Markdown 文档运行脚本。');
        target = await html.capture(scope, owner, pinned);
      } else {
        const yn = this._rendererFor(this.activeFile);
        if (!yn) throw new Error('请先打开一篇 Markdown 笔记。');
        target = await yn.capture(scope, owner, pinned);
      }
      if (pinned) this.turns.set(owner, { token: target.token, file: this.activeFile });
      return target;
    });
  }

  invalidateSelection(owner) {
    for (const page of this.htmlPages.values()) page.invalidate(owner);
    for (const r of this.ynRenderers) r.invalidate(owner);
    this.turns.delete(owner);
  }

  async replaceSelection(token, text, owner, patch = null) {
    return this._enqueue(async () => {
      const turn = this.turns.get(owner);
      const targetFile = turn ? turn.file : this.activeFile;
      if (!targetFile) throw new Error('没有打开的目标文档。');
      if (turn && turn.token !== token) throw new Error('选区授权已过期。');

      try {
        const lst = fs.lstatSync(targetFile, { throwIfNoEntry: false });
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
          throw new Error('原文件已移动或路径发生变化。');
        }
        const isBackground = !sameFile(targetFile, this.activeFile);
        const html = this._htmlFor(targetFile);
        if (html) {
          await html.replace(owner, token, text, patch);
          if (isBackground) await html.save();
        } else {
          const yn = this._rendererFor(targetFile);
          if (!yn) throw new Error('原文档编辑器已释放。');
          if (isBackground && yn.encrypted) {
            throw new Error('加密笔记需要在前台输入保存密码，请回到原文档。');
          }
          await yn.replace(owner, token, text, patch);
          if (isBackground) await yn.saveBackgroundEdit();
        }
      } finally {
        if (turn) this.invalidateSelection(owner);
      }
      this._emitChange();
    });
  }

  async replaceWorkspaceDocument(snapshot, text, patch, validateFn) {
    const owner = 'ws-edit-' + randomUUID();
    try {
      const file = snapshot.file;
      const html = this._htmlFor(file);
      const yn = this._rendererFor(file);
      const holder = html || yn;
      if (!holder) throw new Error('编辑器未挂载该文档。');
      const target = await holder.capture('document', owner, true);
      this.turns.set(owner, { token: target.token, file });
      if (target.revision !== snapshot.documentRevision || target.text !== snapshot.text) {
        throw new Error('文档内容已变化，请重新读取。');
      }
      validateFn();
      await this.replaceSelection(target.token, text, owner, patch);
      if (sameFile(file, this.activeFile)) await this.ensureCurrentSaved();
    } finally {
      this.invalidateSelection(owner);
    }
  }

  destroy() {
    for (const w of this.toolWindows.values()) {
      if (!w.isDestroyed()) w.destroy();
    }
    this.toolWindows.clear();
    for (const p of this.htmlPages.values()) p.destroy();
    this.htmlPages.clear();
    for (const r of this.ynRenderers) r.destroy();
    this.ynRenderers = [];
  }
}

module.exports = {
  isHtmlPath,
  isMarkdownPath,
  sameFile,
  PageWorkspaceController,
};
