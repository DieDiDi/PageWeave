const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  dialog,
  shell,
  safeStorage,
  nativeTheme,
  Menu,
  protocol,
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { isUtf8 } = require('node:buffer');

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'pageweave',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

const {
  ORIGINAL_EXTENSIONS,
  NotesStore,
  wsKey,
  relativeInRoot,
  listSidebarHistory,
  getSidebarTurnDetails,
  undoSidebarTurn,
} = require('./sqlite-store.cjs');
const {
  MARKUP_EXTS,
  READ_PAGE_BYTES,
  normalizeSource,
  sourceRevision,
  fileVersionDigest,
  docIdForPath,
  validateRelativeWorkspacePath,
  resolveWorkspacePath,
  paginate,
  locateInSource,
  pageUtf16Source,
  inspectOutline,
  analyzeWorkspaceLinks,
  compareWorkspaces,
  batchCopyWorkspace,
  listCategoriesForMcp,
  annotateListEntriesWithCategories,
  listOrSearchSingleRoot,
} = require('./mcp-host.cjs');
const { PluginCatalog } = require('./plugin-catalog.cjs');
const { isHtmlPath, sameFile, PageWorkspaceController } = require('./editor-views.cjs');
const { stopNotesService } = require('./notes-service.cjs');
const { hash, atomic, client } = require('./webdav.cjs');
const { syncFolders, accountId } = require('./webdav-folders.cjs');

const profile = app.getPath('userData');
fs.mkdirSync(profile, { recursive: true });
const cfgPath = path.join(profile, 'windows.json');
const turnRegistryPath = path.join(profile, 'sidebar-turns.sqlite');
const localSqlitePath = path.join(profile, 'notes.sqlite');
const legacyJsonPath = path.join(profile, 'notes.json');

const settings = fs.existsSync(cfgPath)
  ? JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  : { roots: [], dav: {}, pluginDirs: [], scriptDir: null, theme: 'system' };
settings.roots ??= [];
settings.dav ??= {};
settings.pluginDirs ??= [];

function persistSettings() {
  atomic(cfgPath, JSON.stringify(settings, null, 2));
}

let win = null;
let workspace = null;
let allowClose = false;

// Workspace Group State
const stores = new Map(); // wsKey -> NotesStore
let localStore = null;
let activeWsKey = null;
let generation = randomUUID().toUpperCase();
let selectedCategoryId = null;
let selectedSidebarFiles = []; // absolute file paths when >= 2 selected in sidebar
let pendingDisclosure = null;

// WebDAV State
const busySync = new Set();
const syncPreviews = new Map();
const selectedParents = new Set();
// Earlier connections only covered selected notebooks. Require one explicit
// account preview before enabling background uploads from the wider root.
settings.davAccounts ??= {};
for (const [key, old] of Object.entries(settings.dav)) {
  if (!old?.address || !old.user) continue;
  let id;
  try {
    id = accountId(old.address, old.user);
  } catch {
    continue;
  }
  if (!settings.davAccounts[id] || (key === 'all' && settings.davAccounts[id].legacy)) {
    settings.davAccounts[id] = {
      address: old.address,
      user: old.user,
      secret: old.secret || settings.davAccounts[id]?.secret,
      auto: false,
      legacy: true,
      parent: key === 'all' ? old.parent : null, managed: old.managed || [],
    };
  }
  delete settings.dav[key];
}
for (const account of Object.values(settings.davAccounts)) {
  if (account.parent) selectedParents.add(account.parent);
  // Before sync modes were recorded, only automatic sync proved that the user
  // had authorized uploads. Keep that decision when they turn off the timer.
  account.bidirectional ??= Boolean(account.auto && account.parent && !account.legacy);
}

// Plugin Panels State
const openedPlugins = new Map(); // pluginId -> { plugin, process, view, url, owner, loading, error, bounds }
const activePluginSlots = { 'notes.sidebar.left': null, 'notes.sidebar.right': null };
const agentTurnGrants = new Map(); // token -> { owner, generation }

const pluginCatalog = new PluginCatalog({
  builtInDir: path.resolve(__dirname, '../Plugins'),
  userPluginsDir: path.join(profile, 'Plugins'),
  getRegisteredDirs: () => settings.pluginDirs || [],
  setRegisteredDirs: (dirs) => {
    settings.pluginDirs = dirs;
    persistSettings();
  },
});

function ensureLocalStore() {
  if (!localStore) {
    localStore = new NotesStore({
      root: null,
      sqlitePath: localSqlitePath,
      legacyJsonPath,
      turnRegistryPath,
    });
  }
  return localStore;
}

function visibleStores() {
  return stores.size > 0 ? [...stores.values()] : [ensureLocalStore()];
}

function activeStore() {
  if (stores.size === 0) return ensureLocalStore();
  return stores.get(activeWsKey) || [...stores.values()][0];
}

function ownerStoreOf(filePath) {
  const resolved = path.resolve(filePath);
  let best = null;
  for (const s of stores.values()) {
    try {
      relativeInRoot(s.root, resolved);
      if (!best || s.root.length > best.root.length) best = s;
    } catch {}
  }
  return best;
}

function addWorkspaceDir(dirPath, { restoring = false } = {}) {
  const real = fs.realpathSync(dirPath);
  if (
    real === path.parse(real).root ||
    [app.getPath('home'), profile].some((p) => p.toLowerCase() === real.toLowerCase()) ||
    real.split(path.sep).some((seg) => seg.toLowerCase() === '.mdai')
  ) {
    throw new Error('请选择一个专用笔记文件夹（不能是系统主目录或 .mdai 内部索引）。');
  }
  const key = wsKey(real);
  if (stores.has(key)) {
    if (!restoring) {
      activeWsKey = key;
      settings.activeRoot = real;
      persistSettings();
    }
    return key;
  }
  const store = new NotesStore({
    root: real,
    sqlitePath: path.join(real, '.mdai', 'library.sqlite'),
    turnRegistryPath,
  });
  stores.set(key, store);
  if (!settings.roots.some((r) => path.resolve(r).toLowerCase() === real.toLowerCase())) {
    settings.roots.push(real);
  }
  generation = randomUUID().toUpperCase();
  if (!restoring || !activeWsKey) {
    activeWsKey = key;
    settings.activeRoot = real;
    persistSettings();
  }
  return key;
}

async function removeWorkspaceKey(key) {
  const store = stores.get(key);
  if (!store) {
    // Unavailable path cleanup
    settings.roots = settings.roots.filter((r) => wsKey(r) !== key);
    persistSettings();
    broadcastState();
    return;
  }
  // Close tabs inside this workspace
  if (workspace) {
    for (const tab of [...workspace.tabs]) {
      try {
        relativeInRoot(store.root, tab.file);
        await workspace.closeTab(tab.file);
      } catch {}
    }
  }
  settings.roots = settings.roots.filter((r) => path.resolve(r).toLowerCase() !== store.root.toLowerCase());
  store.close();
  stores.delete(key);
  generation = randomUUID().toUpperCase();
  if (activeWsKey === key) {
    activeWsKey = stores.keys().next().value || null;
    settings.activeRoot = activeWsKey ? stores.get(activeWsKey).root : null;
  }
  persistSettings();
  broadcastState();
  notifyVisiblePlugins();
}

function titleForRoot(rootPath) {
  const base = path.basename(rootPath);
  const clashes = [...stores.values()].filter((s) => path.basename(s.root).toLowerCase() === base.toLowerCase());
  return clashes.length > 1 ? `${base} · ${path.dirname(rootPath)}` : base;
}

function publicWorkspacePayload() {
  const list = visibleStores().map((s) => {
    const tree = s.sidebarTree();
    return {
      key: tree.key,
      isLocal: !s.root,
      name: s.root ? titleForRoot(s.root) : '本地笔记库',
      baseName: tree.name,
      root: s.root,
      version: tree.version,
      revision: tree.revision,
      categories: tree.categories,
      items: tree.items,
    };
  });
  const unavailable = settings.roots.filter(
    (r) => ![...stores.values()].some((s) => s.root.toLowerCase() === path.resolve(r).toLowerCase()),
  );
  const history = listSidebarHistory([...stores.values()], turnRegistryPath);
  return {
    workspaces: list,
    activeWorkspaceKey: activeStore().key,
    unavailable,
    canUndoSidebar: history.some((t) => t.summary.canUndo),
    disclosure: pendingDisclosure,
    editor: workspace ? workspace.publicState() : null,
    plugins: {
      ...pluginCatalog.publicSnapshot(),
      activeSlots: { ...activePluginSlots },
      opened: [...openedPlugins.entries()].map(([id, p]) => ({
        id,
        loading: p.loading,
        error: p.error,
      })),
    },
    theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
    themeSource: nativeTheme.themeSource,
  };
}

function broadcastState() {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('pw-state', publicWorkspacePayload());
  pendingDisclosure = null;
}

function sendToast(msg) {
  if (win && !win.isDestroyed()) {
    win.webContents.send('pw-toast', String(msg?.message || msg));
  }
}

function notifyVisiblePlugins() {
  for (const slot of Object.keys(activePluginSlots)) {
    const id = activePluginSlots[slot];
    const panel = id ? openedPlugins.get(id) : null;
    if (panel?.view && !panel.view.webContents.isDestroyed() && !panel.loading) {
      panel.view.webContents
        .executeJavaScript('window.dispatchEvent(new Event("pmaster-note-context-change")); true;')
        .catch(() => {});
    }
  }
}

function referenceTabInAgent(docId) {
  const id = 'notes-agent';
  const panel = openedPlugins.get(id);
  if (activePluginSlots['notes.sidebar.left'] !== id || !panel?.view || panel.loading) {
    sendToast('请先打开左侧「笔记 Agent」面板。');
    return;
  }
  panel.view.webContents
    .executeJavaScript(
      `window.dispatchEvent(new CustomEvent("pageweave-reference-tab", { detail: ${JSON.stringify(docId)} })); true;`,
    )
    .catch(() => {});
}

// ---------------- WebDAV Sync with SQLite <-> catalog.json Bridge ----------------
function publicDavAccounts() {
  return Object.entries(settings.davAccounts).map(([id, account]) => {
    const { secret, managed, ...options } = account;
    return { id, ...options, saved: Boolean(secret), bidirectional: canSyncNow(account) };
  });
}

function canSyncNow(account) {
  return Boolean(account?.parent && !account.legacy && account.bidirectional);
}

function includesDirectory(parent, folder) {
  const rel = path.relative(parent, folder);
  return !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function validateDavRoot(id, parent) {
  if (
    !parent ||
    includesDirectory(parent, profile) ||
    includesDirectory(parent, app.getPath('home')) ||
    parent.split(path.sep).some((name) => name.toLowerCase() === '.mdai')
  ) {
    throw Error('请选择专用的本地笔记文件夹。');
  }
  for (const [otherId, other] of Object.entries(settings.davAccounts)) {
    if (otherId === id || !other.parent || other.legacy) continue;
    if (includesDirectory(parent, other.parent) || includesDirectory(other.parent, parent)) {
      throw Error('不同账号的本地同步根目录不能重叠。');
    }
  }
}

// Never silently use a pre-existing folder, even after unlinking an account.
function defaultDavParent() {
  const base = isSmokeTest ? profile : app.getPath('documents');
  if (!fs.existsSync(base)) return null;
  const documents = fs.realpathSync(base);
  for (let i = 1; i <= 100; i++) {
    const dir = path.join(documents, i === 1 ? 'PageWeave' : `PageWeave (${i})`);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) continue;
    if (Object.values(settings.davAccounts).some((a) => a.parent && includesDirectory(dir, a.parent))) continue;
    return dir;
  }
  return null;
}

async function runAccountSync(mode, options, trigger = 'review') {
  const { address, user, parent, remember, auto } = options;
  const id = accountId(address, user);
  const previous = settings.davAccounts[id];
  const scheduled = trigger === 'timer';
  if (options.scheduled || (scheduled && !previous?.auto)) throw Error('自动同步配置已变化');
  if (options.newAccount && previous) throw Error('此账号已连接，请切换到该账号。');
  let password = options.password;
  if (!password && previous?.secret) {
    password = safeStorage.decryptString(Buffer.from(previous.secret, 'base64'));
  }
  const dav = client({ address, user, password, folder: '' });
  if (mode === 'test') return dav.test();
  if (!selectedParents.has(parent)) throw Error('请选择本地笔记文件夹。');
  validateDavRoot(id, parent);
  if (!['preview', 'pull', 'both'].includes(mode) || busySync.size) {
    throw Error('同步方式无效或已有任务运行');
  }
  const sameRoot = previous?.parent === parent;
  const key = id + ':' + hash(parent);
  const direct = trigger !== 'review';
  if (direct && (!sameRoot || !canSyncNow(previous) || mode !== 'both')) {
    throw Error('请先预览并确认双向同步范围。');
  }
  const plans = mode === 'preview' ? new Map() : direct ? null : syncPreviews.get(key);
  if (!direct && !plans) throw Error('请先预览账号同步范围');
  syncPreviews.delete(key);
  let secret = null;
  if (mode !== 'preview' && remember) {
    secret =
      !options.password && previous?.secret
        ? previous.secret
        : safeStorage.encryptString(password).toString('base64');
  }
  busySync.add(id);
  try {
    await workspace?.flushAllSaves();
    // Existing catalogs are kept current by NotesStore._bump(). Never overwrite
    // a downloaded catalog just to refresh its timestamps during preview.
    if (mode !== 'pull') {
      for (const store of stores.values()) {
        if (path.dirname(store.root) !== parent && store.root !== parent) continue;
        const file = path.join(store.root, '.mdai', 'catalog.json');
        if (!fs.existsSync(file) && store.rawData().categories.length) store.exportToCatalog();
      }
    }
    const rows = await syncFolders({
      parent,
      dav,
      profile,
      mode,
      plans,
      managed: sameRoot ? previous.managed : [],
      progress: (i, n, rel) => win?.webContents.send('progress', { id, i, n, rel }),
    });
    if (mode === 'preview') {
      syncPreviews.clear();
      syncPreviews.set(key, plans);
      return rows;
    }

    const visible = new Set(sameRoot ? previous.managed : []);
    // An empty library or a server containing only loose notes should be usable
    // immediately. Respect later removals of this folder from the sidebar.
    if (!sameRoot && (!rows.length || rows.some((row) => row.root === parent))) {
      addWorkspaceDir(parent, { restoring: true });
    }
    for (const row of rows) {
      if (!fs.lstatSync(row.root, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (row.actions.some(([a, p]) => a === '单侧删除' && p === row.name + '/')) continue;
      const wKey = wsKey(row.root);
      const existing = stores.has(wKey);
      if (row.root !== parent && !visible.has(row.name) && !existing) {
        addWorkspaceDir(row.root, { restoring: true });
      }
      if (row.root !== parent) visible.add(row.name);
      const store = stores.get(wKey);
      if (store) {
        row.id = wKey;
        const catalog = path.relative(parent, row.root)
          ? row.name + '/.mdai/catalog.json'
          : '.mdai/catalog.json';
        if (row.actions.some(([a, p]) => a === '下载' && p === catalog)) {
          store.importFromCatalogIfPresent();
        }
        if (row.actions.length) store.refresh();
      }
    }
    settings.davAccounts[id] = {
      address,
      user,
      parent,
      remember,
      secret,
      last: Date.now(),
      auto: Boolean(secret && auto && mode === 'both'),
      bidirectional: mode === 'both',
      managed: [...visible],
    };
    persistSettings();
    if (!scheduled || visible.size !== previous.managed?.length || rows.some((r) => r.actions.length)) {
      broadcastState();
      notifyVisiblePlugins();
    }
    return rows;
  } finally {
    busySync.delete(id);
  }
}

// ---------------- Plugin Views & 21 MCP Tools Host ----------------
function restrictPluginWebContents(wc, allowedUrl) {
  const allowedOrigin = allowedUrl.startsWith('http') ? new URL(allowedUrl).origin : null;
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url) && (!allowedOrigin || !url.startsWith(allowedOrigin))) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (allowedOrigin && url.startsWith(allowedOrigin)) return;
    if (allowedUrl.startsWith('file://') && url === allowedUrl) return;
    e.preventDefault();
  });
}

async function ensurePluginLoaded(plugin) {
  const existing = openedPlugins.get(plugin.id);
  if (existing && !existing.error && existing.view && !existing.view.webContents.isDestroyed()) {
    return existing;
  }
  if (existing) await stopPlugin(plugin.id, false);

  const state = {
    plugin,
    process: null,
    view: null,
    url: null,
    owner: 'plugin-' + randomUUID(),
    loading: true,
    error: null,
    bounds: null,
  };
  openedPlugins.set(plugin.id, state);
  broadcastState();

  try {
    let targetUrl;
    if (plugin.service) {
      const dataDir = path.join(profile, 'PluginData', plugin.id);
      fs.mkdirSync(dataDir, { recursive: true });
      const readyFile = path.join(dataDir, `ready-${randomUUID()}.json`);
      const bundledAcp = path.resolve(
        __dirname,
        '../node_modules/@agentclientprotocol/codex-acp/dist/index.js',
      );
      const child = spawn(process.execPath, [plugin.service.entryPath], {
        cwd: plugin.directory,
        env: {
          ...process.env,
          ...(plugin.id === 'notes-agent' && !process.env.NOTES_AGENT_CODEX_ACP && fs.existsSync(bundledAcp)
            ? { NOTES_AGENT_CODEX_ACP: bundledAcp }
            : {}),
          ELECTRON_RUN_AS_NODE: '1',
          PMASTER_PLUGIN_READY_FILE: readyFile,
          PMASTER_PLUGIN_DATA_DIR: dataDir,
        },
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      state.process = child;
      let stderr = '';
      child.stderr.on('data', (b) => (stderr = (stderr + b).slice(-1800)));

      for (let i = 0; i < 150 && !fs.existsSync(readyFile) && child.exitCode === null; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!fs.existsSync(readyFile)) {
        try {
          child.kill();
        } catch {}
        throw new Error(`${plugin.name} 服务未启动：${stderr}`);
      }
      const { url } = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
      try {
        fs.unlinkSync(readyFile);
      } catch {}
      const parsed = new URL(url);
      if (parsed.hostname !== '127.0.0.1') throw new Error('插件服务地址无效。');
      targetUrl = new URL(plugin.entry, parsed.origin).toString();
    } else {
      targetUrl = 'file:///' + plugin.localEntryPath.replaceAll('\\', '/');
    }

    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'agent-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
      },
    });
    restrictPluginWebContents(view.webContents, targetUrl);
    win.contentView.addChildView(view);
    view.setVisible(false);
    state.view = view;
    state.url = targetUrl;

    if (plugin.service) await view.webContents.loadURL(targetUrl);
    else await view.webContents.loadFile(plugin.localEntryPath);

    state.loading = false;
    broadcastState();
    return state;
  } catch (err) {
    state.loading = false;
    state.error = err.message;
    broadcastState();
    throw err;
  }
}

async function stopPlugin(pluginId, emit = true) {
  if (pluginId === 'notes-agent') {
    for (const grant of agentTurnGrants.values()) {
      workspace?.invalidateSelection(grant.owner);
    }
    agentTurnGrants.clear();
  }
  for (const slot of Object.keys(activePluginSlots)) {
    if (activePluginSlots[slot] === pluginId) activePluginSlots[slot] = null;
  }
  const panel = openedPlugins.get(pluginId);
  if (panel) {
    openedPlugins.delete(pluginId);
    workspace?.invalidateSelection(panel.owner);
    if (panel.view) {
      try {
        win?.contentView.removeChildView(panel.view);
      } catch {}
      try {
        panel.view.webContents.close();
      } catch {}
    }
    if (panel.process) {
      try {
        panel.process.stdin.end();
      } catch {}
      setTimeout(() => {
        try {
          if (panel.process.exitCode === null) panel.process.kill();
        } catch {}
      }, 1200);
    }
  }
  if (emit) broadcastState();
}

function syncPluginBounds(slotRects = {}, overlayHidden = false) {
  for (const [id, panel] of openedPlugins.entries()) {
    if (!panel.view || panel.view.webContents.isDestroyed()) continue;
    const slot = panel.plugin.slot;
    const activeInSlot = activePluginSlots[slot] === id;
    const rect = slotRects[slot];
    if (!activeInSlot || overlayHidden || !rect || rect.width <= 0 || rect.height <= 0 || panel.error) {
      panel.view.setVisible(false);
    } else {
      panel.view.setBounds({
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
      panel.view.setVisible(true);
    }
  }
}

function workspaceInfoForAgent() {
  const realStores = [...stores.values()];
  const roots = realStores.map((s) => ({
    key: s.key,
    name: path.basename(s.root),
    path: s.root,
  }));
  const info = {
    roots,
    name: roots.map((r) => r.name).join('、'),
    path: roots.map((r) => r.path).join('\n'),
    id: generation,
  };
  if (selectedSidebarFiles.length < 2 && workspace?.activeFile) {
    const owner = ownerStoreOf(workspace.activeFile);
    if (owner) {
      const rel = relativeInRoot(owner.root, workspace.activeFile);
      info.currentFile = realStores.length === 1 ? rel : `${titleForRoot(owner.root)} / ${rel}`;
    }
  }
  return info;
}

function sidebarMultiSelectRefs() {
  const unique = [];
  const seen = new Set();
  for (const f of selectedSidebarFiles) {
    const ext = path.extname(f).toLowerCase();
    if (!ORIGINAL_EXTENSIONS.has(ext)) continue;
    const k = f.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(f);
  }
  if (unique.length < 2) return [];
  return unique.map((f) => ({
    id: docIdForPath(f),
    title: path.basename(f),
  }));
}

function describeDocumentSnapshot(snap) {
  if (!snap) return null;
  const owner = ownerStoreOf(snap.file);
  let relPath;
  if (owner) {
    const rel = relativeInRoot(owner.root, snap.file);
    relPath = stores.size <= 1 ? rel : `${titleForRoot(owner.root)} / ${rel}`;
  }
  return {
    id: docIdForPath(snap.file),
    title: path.basename(snap.file),
    ...(relPath ? { relativePath: relPath } : {}),
    text: snap.text,
    canEditDocument: Boolean(snap.canEditDocument),
    ...(snap.documentRevision ? { documentRevision: snap.documentRevision } : {}),
    canEditCursor: Boolean(snap.canEditCursor),
    ...(snap.cursorRevision ? { cursorRevision: snap.cursorRevision } : {}),
    ...(snap.cursor ? { cursor: snap.cursor } : {}),
    ...(snap.selection
      ? {
          selection: snap.selection,
          selectionSource: snap.selectionSource,
          previewUnmapped: Boolean(snap.previewUnmapped),
          editableSelection: Boolean(snap.editableSelection),
          ...(snap.selectionRevision ? { selectionRevision: snap.selectionRevision } : {}),
        }
      : {}),
  };
}

async function handleWorkspaceMcpCall(sessionId, turnID, name, args = {}) {
  if (sessionId !== generation) {
    throw new Error('工作目录列表已变化，请重新发送。');
  }
  const offset = Number(args.offset ?? 0);
  if (offset < 0) throw new Error('起点不能为负。');

  // 1. Editor & Structure tools
  if (
    [
      'list_open_tabs',
      'get_active_document',
      'get_selection',
      'list_selections',
      'document_outline',
      'reveal_range',
      'set_selection',
    ].includes(name)
  ) {
    const describeTab = (filePath) => {
      const row = { tabID: docIdForPath(filePath), name: path.basename(filePath) };
      const owner = ownerStoreOf(filePath);
      if (owner) {
        row.workspace = owner.key;
        row.path = relativeInRoot(owner.root, filePath);
      }
      return row;
    };

    if (name === 'list_open_tabs') {
      const rows = (workspace?.tabs || []).map((t) => {
        const row = describeTab(t.file);
        row.active = sameFile(workspace.activeFile, t.file);
        row.supportsLocation = Boolean(t.supportsPreview && (row.active || row.workspace));
        return row;
      });
      return paginate(rows, offset, 100);
    }

    if (name === 'get_selection' || name === 'list_selections') {
      const snap = await workspace?.activeDocumentSnapshot();
      if (!snap) return { hasSelection: false, entries: [] };
      const row = describeTab(snap.file);
      row.hasSelection = Boolean(snap.selection);
      if (snap.cursor) row.cursor = snap.cursor;
      if (snap.selection) row.text = snap.selection;
      if (snap.selectionSource) row.source = snap.selectionSource;
      row.previewUnmapped = Boolean(snap.previewUnmapped);
      row.editable = Boolean(snap.editableSelection);
      if (snap.selectionFrom !== undefined && snap.selectionTo !== undefined) {
        row.from = snap.selectionFrom;
        row.to = snap.selectionTo;
        if (snap.canEditDocument) row.revision = sourceRevision(normalizeSource(snap.text));
      }
      if (name === 'list_selections') {
        return { entries: snap.selection ? [row] : [], source: 'live' };
      }
      return row;
    }

    if (name === 'get_active_document' && !workspace?.activeFile) {
      return { active: false };
    }

    // Resolve target document
    let targetFile = null;
    const reqStore = () => {
      if (!args.workspace && stores.size === 1) return [...stores.values()][0];
      const st = stores.get(args.workspace);
      if (!st) throw new Error('请使用本轮已添加的工作目录标识指定 workspace。');
      return st;
    };

    if (args.path) {
      if (args.tabID) throw new Error('请使用 tabID 或工作目录路径中的一种。');
      const rel = validateRelativeWorkspacePath(args.path);
      targetFile = resolveWorkspacePath(reqStore().root, rel);
    } else if (args.tabID) {
      const tab = workspace?.tabs.find((t) => t.id === args.tabID && t.supportsPreview);
      if (!tab) throw new Error('标签页已关闭或不支持定位。');
      if (!sameFile(workspace.activeFile, tab.file)) {
        const owner = ownerStoreOf(tab.file);
        if (!owner) throw new Error('请先切换到工作目录外的文档。');
        resolveWorkspacePath(owner.root, relativeInRoot(owner.root, tab.file));
      }
      targetFile = tab.file;
    } else {
      if (!workspace?.activeTab?.supportsPreview) {
        throw new Error('请先打开 Markdown 或 HTML 文档。');
      }
      targetFile = workspace.activeFile;
    }

    const ext = path.extname(targetFile).replace(/^\./, '').toLowerCase();
    if (!MARKUP_EXTS.has(ext)) throw new Error('仅支持 Markdown 和 HTML 文档。');

    const isLive = sameFile(workspace?.activeFile, targetFile);
    let sourceText;
    if (isLive) {
      sourceText = await workspace.agentSource(targetFile);
    } else {
      const owner = ownerStoreOf(targetFile) || reqStore();
      const full = resolveWorkspacePath(owner.root, relativeInRoot(owner.root, targetFile));
      const bytes = fs.readFileSync(full);
      if (!isUtf8(bytes)) throw new Error('文档不是有效的 UTF-8 编码。');
      sourceText = normalizeSource(bytes.toString('utf8'));
    }

    const base = { ...describeTab(targetFile), source: isLive ? 'editor' : 'disk' };
    if (name === 'get_active_document') {
      return { ...base, active: true, ...pageUtf16Source(sourceText, offset) };
    }
    if (name === 'document_outline') {
      return { ...base, ...inspectOutline(sourceText, ext, args, offset) };
    }
    // reveal_range / set_selection
    const rev = sourceRevision(sourceText);
    const [from, to] = locateInSource(sourceText, args, rev);
    if (!isLive) {
      await workspace.open(targetFile);
    }
    const ok = await workspace.locateSource(targetFile, sourceText, from, to, name === 'set_selection');
    if (!ok) throw new Error('文档或编辑器状态已变化，请重新定位。');
    return {
      ...base,
      from,
      to,
      revision: rev,
      selected: name === 'set_selection',
      revealed: true,
    };
  }

  // Remaining tools require at least 1 connected workspace
  const connectedStores = [...stores.values()];
  if (!connectedStores.length) throw new Error('请先添加工作目录。');

  const getStore = (paramKey = 'workspace') => {
    if (args[paramKey] === undefined && paramKey === 'workspace' && connectedStores.length === 1) {
      return connectedStores[0];
    }
    const st = stores.get(args[paramKey]);
    if (!st) throw new Error(`请使用本轮已添加的工作目录标识指定 ${paramKey}。`);
    return st;
  };

  // 2. Batch comparison, links, copy
  if (name === 'workspace_compare') {
    const acrossAll = args.workspace === undefined && connectedStores.length > 1;
    if (acrossAll && (args.paths !== undefined || args.otherWorkspace !== undefined)) {
      throw new Error('指定文件清单时请同时指定对应的 workspace。');
    }
    const chosen = acrossAll ? connectedStores : [getStore('workspace')];
    if (args.otherWorkspace !== undefined) {
      const other = getStore('otherWorkspace');
      if (chosen.includes(other)) throw new Error('同目录比对请将文件放在同一个 paths 清单。');
      chosen.push(other);
    }
    return compareWorkspaces(chosen, args, offset);
  }

  if (name === 'workspace_links') {
    const st = getStore('workspace');
    const rel = validateRelativeWorkspacePath(args.path, true);
    const res = analyzeWorkspaceLinks(st.root, rel, args.backlinks ?? true, args.filter || 'all', offset);
    return { ...res, workspace: st.key, path: rel };
  }

  if (name === 'workspace_copy') {
    const srcStore = getStore('workspace');
    const dstStore = getStore('destinationWorkspace');
    if (busySync.size > 0) {
      throw new Error('目标工作目录正在同步，请稍后再试。');
    }
    const res = batchCopyWorkspace(srcStore, dstStore, args);
    broadcastState();
    return res;
  }

  // 3. Sidebar History & Undo
  if (name === 'sidebar_history') {
    const turns = listSidebarHistory(connectedStores, turnRegistryPath);
    if (args.turnID !== undefined) {
      const wanted = String(args.turnID).toUpperCase();
      const found = turns.find((t) => t.id === wanted);
      if (!found) throw new Error('找不到对应的侧栏整理记录。');
      return getSidebarTurnDetails(found, connectedStores, offset);
    }
    const page = turns.slice(offset, offset + 50);
    const reply = { turns: page.map((t) => t.summary), totalTurns: turns.length };
    if (offset + page.length < turns.length) reply.nextOffset = offset + page.length;
    return reply;
  }

  if (name === 'sidebar_undo') {
    if (!args.turnID) throw new Error('请先用 sidebar_history 确认要撤销的轮次。');
    const res = undoSidebarTurn(args.turnID, connectedStores, turnRegistryPath);
    for (const s of connectedStores) s.refresh();
    if (selectedCategoryId && !activeStore().sidebarTree().catById.has(selectedCategoryId)) {
      selectedCategoryId = null;
    }
    broadcastState();
    return res;
  }

  // 4. Categories & Sidebar mutations
  if (name === 'workspace_categories') {
    let selInfo = null;
    if (selectedCategoryId) {
      const cur = activeStore();
      if (cur.root) {
        const tree = cur.sidebarTree();
        if (tree.catById.has(selectedCategoryId)) {
          const p = [];
          let c = selectedCategoryId;
          while (c && tree.catById.has(c)) {
            p.unshift(tree.catById.get(c).name);
            c = tree.catById.get(c).parentID;
          }
          selInfo = { workspace: cur.key, categoryID: selectedCategoryId, categoryPath: p };
        }
      }
    }
    return listCategoriesForMcp(connectedStores, args, selInfo);
  }

  if (name === 'workspace_sidebar') {
    const st = getStore('workspace');
    const op = String(args.operation || '');
    const res = st.runAgentSidebarMutation(turnID || randomUUID(), op, () => {
      const tree = st.sidebarTree();
      if (args.version !== tree.version) {
        throw new Error('侧栏已变化，请用 workspace_categories 获取当前版本。');
      }
      const visibleCatSet = new Set(tree.categories.map((c) => c.id));
      const requireCat = (param) => {
        const val = String(args[param] || '').toUpperCase();
        if (!visibleCatSet.has(val)) throw new Error(`没有找到对应的侧栏分类，请核对 ${param}。`);
        return val;
      };
      const resolveTarget = () => (args.targetID === 'root' ? null : requireCat('targetID'));
      const resolveItems = () => {
        const visibleItemMap = new Map(tree.items.map((i) => [i.id, i]));
        const selected = new Set();
        for (const rawId of args.itemIDs || []) {
          const id = String(rawId).toUpperCase();
          if (!visibleItemMap.has(id)) throw new Error('入口或文件标识无效，未修改任何归属。');
          selected.add(id);
        }
        if (Array.isArray(args.paths) && args.paths.length) {
          const wanted = new Set(args.paths);
          const matched = tree.items.filter((i) => !i.isShortcut && wanted.has(i.name));
          if (matched.length !== wanted.size) {
            throw new Error('部分文件未在侧栏中找到，请核对文件名或使用 itemIDs。');
          }
          for (const m of matched) selected.add(m.id);
        }
        if (!selected.size) throw new Error('请选择侧栏文件或入口。');
        return { selected: [...selected], visibleItemMap };
      };

      const payload = { workspace: st.key, operation: op };
      if (op === 'create' || op === 'update') {
        if (op === 'update' && args.name === undefined && args.icon === undefined && args.colorHex === undefined) {
          throw new Error('请提供要更新的名称、图标或颜色。');
        }
        const orig = op === 'update' ? tree.catById.get(requireCat('categoryID')) : null;
        const parentId = orig ? orig.parentID : resolveTarget();
        const catName = args.name !== undefined ? args.name : orig?.name;
        const icon = args.icon !== undefined ? args.icon : orig?.icon || 'folder';
        const colorHex = args.colorHex !== undefined ? args.colorHex : orig?.colorHex;
        const savedId = st.saveCategory({ id: orig?.id || null, parentId, name: catName, icon, colorHex }, false);
        payload.categoryID = savedId;
        payload.name = String(catName).trim();
        return { changed: true, payload };
      }
      if (op === 'move') {
        const cid = requireCat('categoryID');
        const changed = st.moveCategory(cid, resolveTarget(), false);
        return { changed, payload };
      }
      if (op === 'reorder') {
        const cid = requireCat('categoryID');
        const before = args.beforeID !== undefined ? requireCat('beforeID') : null;
        const changed = st.reorderCategory(cid, before, false);
        return { changed, payload };
      }
      if (op === 'assign') {
        const { selected, visibleItemMap } = resolveItems();
        const target = resolveTarget();
        const toMove = selected.filter((id) => (visibleItemMap.get(id)?.categoryID || null) !== target);
        if (toMove.length) st.moveItems(toMove, target, false);
        payload.moved = toMove.length;
        payload.alreadyAssigned = selected.length - toMove.length;
        return { changed: toMove.length > 0, payload };
      }
      if (op === 'remove_category') {
        const cid = requireCat('categoryID');
        const out = st.removeSelection({ categoryIds: [cid] }, false);
        payload.removedCategories = out.removedCategories;
        payload.unassigned = out.unassigned;
        return { changed: out.removedCategories > 0, payload };
      }
      if (op === 'add_shortcut') {
        const srcWs = stores.get(args.sourceWorkspace);
        if (!srcWs?.root || !args.path) throw new Error('仅能添加已授权目录内的原文件入口。');
        const full = resolveWorkspacePath(srcWs.root, validateRelativeWorkspacePath(args.path));
        const sc = st.addShortcut(full, resolveTarget(), false);
        if (!sc.added) throw new Error('该文件已在侧栏中。');
        payload.itemID = sc.id;
        return { changed: true, payload };
      }
      if (op === 'remove_shortcuts') {
        const { selected, visibleItemMap } = resolveItems();
        if (!selected.every((id) => visibleItemMap.get(id)?.isShortcut)) {
          throw new Error('只能移除入口，不能用这个操作删除文件。');
        }
        const out = st.removeSelection({ itemIds: selected }, false);
        payload.removedShortcuts = out.removedItems;
        return { changed: out.removedItems > 0, payload };
      }
      if (op === 'expand' || op === 'collapse') {
        const cid = args.categoryID === 'root' ? null : requireCat('categoryID');
        pendingDisclosure = {
          workspace: st.key,
          categoryID: cid,
          expand: op === 'expand',
          recursive: Boolean(args.recursive),
        };
        return { changed: false, payload };
      }
      throw new Error('不支持该侧栏操作。');
    });

    if (selectedCategoryId && !activeStore().sidebarTree().catById.has(selectedCategoryId)) {
      selectedCategoryId = null;
    }
    broadcastState();
    return res;
  }

  // 5. Ordinary File Tools: workspace_list, workspace_search, workspace_read, workspace_write, workspace_edit, workspace_trash
  if ((name === 'workspace_list' || name === 'workspace_search') && args.workspace === undefined && connectedStores.length > 1) {
    const rel = validateRelativeWorkspacePath(args.path, true);
    if (rel) throw new Error('已打开多个工作目录，请指定 workspace 参数并使用相对路径。');
    const rows = [];
    let skip = offset;
    let large = 0;
    for (const s of connectedStores) {
      const part = listOrSearchSingleRoot(s.root, name, args, skip, 150 - rows.length);
      large += part.largeFilesNotSearched || 0;
      for (const r of part.entries) rows.push({ ...r, workspace: s.key });
      if (part.nextOffset !== undefined) {
        return annotateListEntriesWithCategories(
          { entries: rows, nextOffset: offset + rows.length, largeFilesNotSearched: large },
          connectedStores,
        );
      }
      skip = Math.max(0, skip - (part.matched || 0));
    }
    return annotateListEntriesWithCategories({ entries: rows, largeFilesNotSearched: large }, connectedStores);
  }

  const st = getStore('workspace');
  if (name === 'workspace_list' || name === 'workspace_search') {
    const res = listOrSearchSingleRoot(st.root, name, args);
    delete res.matched;
    res.workspace = st.key;
    return annotateListEntriesWithCategories(res, [st]);
  }

  const relPath = validateRelativeWorkspacePath(args.path, false);
  const isBase64 = args.encoding === 'base64';

  if (name === 'workspace_write' && args.version === undefined) {
    const bytes = isBase64 ? Buffer.from(String(args.content || ''), 'base64') : Buffer.from(String(args.content || ''), 'utf8');
    const full = resolveWorkspacePath(st.root, relPath, { makeParents: true, allowMissingLeaf: true });
    if (fs.existsSync(full)) throw new Error('文件已存在，覆盖写入必须先读取并提交 version。');
    fs.writeFileSync(full, bytes, { flag: 'wx' });
    st.refresh();
    broadcastState();
    notifyVisiblePlugins();
    return { workspace: st.key, created: relPath, version: fileVersionDigest(bytes, relPath, st.key) };
  }

  const fullFile = resolveWorkspacePath(st.root, relPath);
  const liveSnap = await workspace?.workspaceSnapshot(fullFile);
  const liveEditable = liveSnap && sameFile(liveSnap.file, fullFile) && liveSnap.canEditDocument ? liveSnap : null;

  if (name === 'workspace_read') {
    const bytes = liveEditable ? Buffer.from(liveEditable.text, 'utf8') : fs.readFileSync(fullFile);
    const ver = fileVersionDigest(bytes, relPath, st.key);
    const reply = { workspace: st.key, path: relPath, version: ver, bytes: bytes.length };
    if (args.metadataOnly) return reply;
    if (offset > bytes.length) throw new Error('读取起点超出文件长度。');
    const windowBuf = bytes.subarray(offset, Math.min(bytes.length, offset + READ_PAGE_BYTES));
    let end = windowBuf.length;
    if (isBase64) {
      reply.content = windowBuf.toString('base64');
    } else {
      while (end < bytes.length - offset && end > 0 && (windowBuf[end] & 0xc0) === 0x80) end -= 1;
      const slice = windowBuf.subarray(0, end);
      if (!isUtf8(slice) || slice.includes(0)) throw new Error('请使用 base64 读取二进制文件。');
      reply.content = slice.toString('utf8');
    }
    if (offset + end < bytes.length) reply.nextOffset = offset + end;
    return reply;
  }

  const curBytes = liveEditable ? Buffer.from(liveEditable.text, 'utf8') : fs.readFileSync(fullFile);
  const curVersion = fileVersionDigest(curBytes, relPath, st.key);
  if (args.version !== curVersion) {
    throw new Error('文件版本已变化，请重新读取后再操作。');
  }

  if (name === 'workspace_trash') {
    const openTab = workspace?.tabs.find((t) => sameFile(t.file, fullFile));
    if (openTab) {
      const diskBytes = fs.readFileSync(fullFile);
      if (
        liveEditable &&
        isUtf8(diskBytes) &&
        normalizeSource(diskBytes.toString('utf8')) !== normalizeSource(liveEditable.text)
      ) {
        throw new Error('请先保存当前文档再移至废纸篓。');
      }
      await workspace.closeTab(fullFile);
    }
    await shell.trashItem(fullFile);
    st.refresh();
    broadcastState();
    notifyVisiblePlugins();
    return { workspace: st.key, trashed: relPath };
  }

  let nextBytes;
  let editPatch = null;
  if (name === 'workspace_write') {
    nextBytes = isBase64
      ? Buffer.from(String(args.content || ''), 'base64')
      : Buffer.from(String(args.content || ''), 'utf8');
  } else if (name === 'workspace_edit') {
    if (!isUtf8(curBytes)) throw new Error('仅支持对 UTF-8 文本文件执行精确替换。');
    const curStr = curBytes.toString('utf8');
    const oldText = String(args.oldText || '');
    const newText = String(args.newText ?? '');
    const firstIdx = curStr.indexOf(oldText);
    if (!oldText || firstIdx < 0 || curStr.lastIndexOf(oldText) !== firstIdx) {
      throw new Error('原文未找到或不唯一，请重新读取并增加定位上下文。');
    }
    editPatch = { old: oldText, new: newText };
    nextBytes = Buffer.from(curStr.slice(0, firstIdx) + newText + curStr.slice(firstIdx + oldText.length), 'utf8');
  } else {
    throw new Error('不支持该文件操作。');
  }

  if (liveEditable) {
    if (!isUtf8(nextBytes)) throw new Error('已打开的文档只支持写入有效的 UTF-8 文本。');
    await workspace.replaceWorkspaceDocument(liveEditable, nextBytes.toString('utf8'), editPatch, () => {
      resolveWorkspacePath(st.root, relPath);
    });
    const updatedSnap = await workspace.workspaceSnapshot(fullFile);
    const finalBytes = updatedSnap ? Buffer.from(updatedSnap.text, 'utf8') : fs.readFileSync(fullFile);
    return {
      workspace: st.key,
      updated: relPath,
      bytes: finalBytes.length,
      version: fileVersionDigest(finalBytes, relPath, st.key),
    };
  }

  const openUnmountedTab = workspace?.tabs.find((t) => sameFile(t.file, fullFile));
  if (openUnmountedTab) {
    throw new Error('该文件已在标签栏打开，请切换到该标签或先关闭它再通过文件工具修改。');
  }
  atomic(fullFile, nextBytes);
  return {
    workspace: st.key,
    updated: relPath,
    bytes: nextBytes.length,
    version: fileVersionDigest(nextBytes, relPath, st.key),
  };
}

// ---------------- Plugin IPC Handler ----------------
ipcMain.handle('plugin', async (e, msg) => {
  const panel = [...openedPlugins.values()].find((p) => p.view?.webContents.mainFrame === e.senderFrame);
  if (!panel || !msg || typeof msg.method !== 'string') throw new Error('未授权的插件请求。');

  const { plugin, owner } = panel;
  const isBundledAgent = plugin.bundled && plugin.id === 'notes-agent';
  const isVisible = activePluginSlots[plugin.slot] === plugin.id;
  const method = msg.method;
  const params = msg.params || {};

  const continuation =
    isBundledAgent &&
    ['replaceSelection', 'releaseSelection', 'workspaceRequest', 'getWorkspace'].includes(method);

  if (!continuation && !isVisible) {
    if (method === 'getActiveDocument') return { document: null };
    throw new Error('请先打开插件侧栏。');
  }

  const requirePerm = (perm) => {
    if (!plugin.permissions.includes(perm)) throw new Error('插件缺少所需权限：' + perm);
  };

  if (method === 'getHostInfo') return {};

  if (method === 'getWorkspace') {
    requirePerm('notes.workspaceFiles');
    if (!isBundledAgent) throw new Error('未授权。');
    return {
      workspace: workspaceInfoForAgent(),
      sidebar: sidebarMultiSelectRefs(),
    };
  }

  if (method === 'workspaceRequest') {
    requirePerm('notes.workspaceFiles');
    if (!isBundledAgent) throw new Error('未授权。');
    return handleWorkspaceMcpCall(params.id, params.turnID, params.name, params.args || {});
  }

  if (method === 'getSettings') {
    requirePerm('notes.create');
    const dir = settings.scriptDir && fs.existsSync(settings.scriptDir)
      ? settings.scriptDir
      : activeStore().root || null;
    return { directory: dir };
  }

  if (method === 'chooseDirectory') {
    requirePerm('notes.create');
    const res = await dialog.showOpenDialog(win, {
      title: '选择笔记保存目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!res.canceled && res.filePaths[0]) {
      settings.scriptDir = fs.realpathSync(res.filePaths[0]);
      persistSettings();
    }
    return { directory: settings.scriptDir || activeStore().root || null };
  }

  if (method === 'createNote') {
    requirePerm('notes.create');
    const st = activeStore();
    if (!st.root) {
      const targetDir = settings.scriptDir && fs.existsSync(settings.scriptDir) ? settings.scriptDir : null;
      if (!targetDir) throw new Error('请先在左侧添加工作目录，或在脚本面板选择目录。');
      const key = addWorkspaceDir(targetDir);
      const created = stores.get(key).createNote({
        name: params.title,
        categoryId: selectedCategoryId,
        markdown: params.markdown || '',
      });
      await workspace.open(created.filePath);
      if (!workspace.editMode) await workspace.showSource(true);
      broadcastState();
      return { name: created.name };
    }
    const created = st.createNote({
      name: params.title,
      categoryId: selectedCategoryId,
      markdown: params.markdown || '',
    });
    await workspace.open(created.filePath);
    if (!workspace.editMode) await workspace.showSource(true);
    broadcastState();
    notifyVisiblePlugins();
    return { name: created.name };
  }

  if (method === 'getActiveDocument') {
    requirePerm('notes.readActive');
    const snap = await workspace?.activeDocumentSnapshot();
    const reply = { document: describeDocumentSnapshot(snap) };
    if (isBundledAgent) {
      reply.workspace = workspaceInfoForAgent();
      reply.sidebar = sidebarMultiSelectRefs();
    }
    return reply;
  }

  if (method === 'getOpenDocuments') {
    requirePerm('notes.readActive');
    const wantedIds = Array.isArray(params.ids) ? params.ids : [];
    const out = [];
    for (const tab of workspace?.tabs || []) {
      if (!tab.supportsPreview) continue;
      if (wantedIds.length && !wantedIds.includes(tab.id)) continue;
      let text;
      if (sameFile(workspace.activeFile, tab.file)) {
        const snap = await workspace.activeDocumentSnapshot();
        text = snap?.text;
      }
      if (typeof text !== 'string' && fs.existsSync(tab.file)) {
        const b = fs.readFileSync(tab.file);
        if (isUtf8(b)) text = normalizeSource(b.toString('utf8'));
      }
      const owner = ownerStoreOf(tab.file);
      const rel = owner
        ? stores.size <= 1
          ? relativeInRoot(owner.root, tab.file)
          : `${titleForRoot(owner.root)} / ${relativeInRoot(owner.root, tab.file)}`
        : undefined;
      out.push({
        id: tab.id,
        title: tab.name,
        ...(rel ? { relativePath: rel } : {}),
        ...(wantedIds.length && typeof text === 'string' ? { text } : {}),
      });
    }
    // Also support reading unopened multi-selected sidebar references
    for (const f of selectedSidebarFiles) {
      const id = docIdForPath(f);
      if (wantedIds.includes(id) && !out.some((d) => d.id === id) && fs.existsSync(f)) {
        const b = fs.readFileSync(f);
        if (isUtf8(b)) {
          const owner = ownerStoreOf(f);
          const rel = owner
            ? stores.size <= 1
              ? relativeInRoot(owner.root, f)
              : `${titleForRoot(owner.root)} / ${relativeInRoot(owner.root, f)}`
            : undefined;
          out.push({
            id,
            title: path.basename(f),
            ...(rel ? { relativePath: rel } : {}),
            text: normalizeSource(b.toString('utf8')),
          });
        }
      }
    }
    return { documents: out };
  }

  if (method === 'getSelection') {
    requirePerm('notes.readSelection');
    const scope = params.scope || (params.requireNonempty ? 'selection' : 'script');
    if (isBundledAgent) {
      if (scope === 'script') throw new Error('请明确指定 AI 编辑范围。');
      if (agentTurnGrants.size >= 64) throw new Error('已有 64 个编辑范围等待处理，请等待部分任务完成。');
      const turnOwner = 'agent-turn-' + randomUUID();
      const gen = generation;
      const target = await workspace.captureSelection(scope, turnOwner, true);
      if (gen !== generation) {
        workspace.invalidateSelection(turnOwner);
        throw new Error('工作目录列表已变化，请重新发送。');
      }
      agentTurnGrants.set(target.token, { owner: turnOwner, generation: gen });
      return {
        text: target.text,
        token: target.token,
        documentID: docIdForPath(target.file),
        selectionRevision: target.revision,
        scope,
        ...(target.position ? { position: target.position } : {}),
      };
    }
    const target = await workspace.captureSelection(scope, owner, false);
    return {
      text: target.text,
      token: target.token,
      documentID: docIdForPath(target.file),
      selectionRevision: target.revision,
      scope,
      ...(target.position ? { position: target.position } : {}),
    };
  }

  if (method === 'releaseSelection') {
    requirePerm('notes.readSelection');
    if (isBundledAgent) {
      const grant = agentTurnGrants.get(params.token);
      if (grant) {
        agentTurnGrants.delete(params.token);
        workspace?.invalidateSelection(grant.owner);
      }
    } else {
      workspace?.invalidateSelection(owner);
    }
    return {};
  }

  if (method === 'replaceSelection') {
    requirePerm('notes.replaceSelection');
    if (isBundledAgent) {
      const grant = agentTurnGrants.get(params.token);
      if (!grant) throw new Error('选区授权已过期。');
      agentTurnGrants.delete(params.token);
      try {
        if (grant.generation !== generation) throw new Error('工作目录列表已变化，请重新发送。');
        await workspace.replaceSelection(params.token, params.text, grant.owner);
      } finally {
        workspace?.invalidateSelection(grant.owner);
      }
    } else {
      await workspace.replaceSelection(params.token, params.text, owner);
    }
    notifyVisiblePlugins();
    return { applied: true };
  }

  throw new Error('宿主不支持此插件操作：' + method);
});

// ---------------- Main UI Actions & Native Context Menus ----------------
async function openOriginalDialog({ categoryId = null, addingPreview = false, targetSlot = null } = {}) {
  const res = await dialog.showOpenDialog(win, {
    title: '打开原文件',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Markdown 与 HTML', extensions: ['md', 'markdown', 'mdx', 'html', 'htm'] }],
  });
  if (res.canceled || !res.filePaths.length) return;
  const st = activeStore();
  for (let i = 0; i < res.filePaths.length; i++) {
    const file = fs.realpathSync(res.filePaths[i]);
    const owner = ownerStoreOf(file);
    if (!owner) {
      st.addShortcut(file, categoryId);
    }
    await workspace.open(file, {
      addingPreview: addingPreview && i === 0,
      target: i === 0 ? targetSlot : null,
    });
  }
  broadcastState();
  notifyVisiblePlugins();
}

async function importItemsDialog({ categoryId = null, chooseFolders = false } = {}) {
  const res = await dialog.showOpenDialog(win, {
    title: chooseFolders ? '添加文件夹' : activeStore().root ? '导入文件到工作目录' : '添加文件',
    properties: chooseFolders
      ? ['openDirectory', 'multiSelections']
      : ['openFile', 'multiSelections'],
    ...(chooseFolders
      ? {}
      : { filters: [{ name: '文档与资源', extensions: ['md', 'markdown', 'mdx', 'html', 'htm'] }] }),
  });
  if (res.canceled || !res.filePaths.length) return null;
  const st = activeStore();
  const result = st.importEntries(res.filePaths, categoryId);
  broadcastState();
  notifyVisiblePlugins();
  return result;
}

async function packageActiveWorkspace() {
  const st = activeStore();
  const res = await dialog.showSaveDialog(win, {
    title: '打包笔记 · ' + (st.root ? path.basename(st.root) : '本地笔记'),
    defaultPath: 'PageWeave 文档',
    buttonLabel: '打包',
  });
  if (res.canceled || !res.filePath) return null;
  const pkg = st.packageNotes(res.filePath);
  const choice = await dialog.showMessageBox(win, {
    type: 'info',
    title: '笔记打包完成',
    message: '笔记打包完成',
    detail: `已复制 ${pkg.files} 个文件，创建 ${pkg.categories} 个分类文件夹。${pkg.renamed ? `\n已调整 ${pkg.renamed} 个名称以避免冲突。` : ''}\n${pkg.destination}`,
    buttons: ['在资源管理器中显示', '好'],
    defaultId: 0,
  });
  if (choice.response === 0) shell.showItemInFolder(pkg.destination);
  return pkg;
}

function buildMoveToCategorySubmenu(store, onPick) {
  const tree = store.sidebarTree();
  const makeChildren = (parentId) => {
    const cats = tree.categoryChildren.get(parentId) || [];
    return cats.map((c) => {
      const sub = tree.categoryChildren.get(c.id) || [];
      if (!sub.length) {
        return { label: c.name, click: () => onPick(c.id) };
      }
      return {
        label: c.name,
        submenu: [
          { label: `放入「${c.name}」`, click: () => onPick(c.id) },
          { type: 'separator' },
          ...makeChildren(c.id),
        ],
      };
    });
  };
  return [
    { label: '未分类', click: () => onPick(null) },
    ...(tree.categories.length ? [{ type: 'separator' }, ...makeChildren(null)] : []),
  ];
}

const uiActions = {
  init() {
    return publicWorkspacePayload();
  },

  setTheme(mode) {
    settings.theme = mode;
    nativeTheme.themeSource = mode;
    persistSettings();
    broadcastState();
  },

  async syncLayout({ boardRect, pluginRects, overlayHidden }) {
    await workspace?.syncBounds(boardRect, overlayHidden);
    syncPluginBounds(pluginRects || {}, Boolean(overlayHidden));
  },

  setSelectedSidebar({ categoryId, files, workspaceKey }) {
    if (workspaceKey && stores.has(workspaceKey)) {
      activeWsKey = workspaceKey;
      settings.activeRoot = stores.get(workspaceKey).root;
      persistSettings();
    }
    if (categoryId !== undefined) selectedCategoryId = categoryId;
    if (Array.isArray(files)) {
      selectedSidebarFiles = files;
      notifyVisiblePlugins();
    }
  },

  async addWorkspace() {
    const res = await dialog.showOpenDialog(win, {
      title: '添加工作目录',
      properties: ['openDirectory', 'multiSelections', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return;
    for (const dir of res.filePaths) {
      addWorkspaceDir(dir);
    }
    broadcastState();
    notifyVisiblePlugins();
  },

  focusWorkspace({ key }) {
    if (stores.has(key)) {
      activeWsKey = key;
      settings.activeRoot = stores.get(key).root;
      selectedCategoryId = null;
      persistSettings();
      broadcastState();
    }
  },

  async removeWorkspace({ key }) {
    const st = stores.get(key);
    const name = st ? path.basename(st.root) : key;
    const ans = await dialog.showMessageBox(win, {
      type: 'warning',
      title: '移除工作目录',
      message: `移除工作目录「${name}」？`,
      detail: '将关闭相关文档标签并收回该目录的 Agent 授权。磁盘上的原始文件与 .mdai 索引都会保留。',
      buttons: ['取消', '移除'],
      cancelId: 0,
      defaultId: 1,
    });
    if (ans.response === 1) await removeWorkspaceKey(key);
  },

  refreshWorkspaces() {
    for (const s of visibleStores()) s.refresh();
    broadcastState();
    notifyVisiblePlugins();
  },

  undoLastAgentTurn() {
    const res = undoSidebarTurn(null, [...stores.values()], turnRegistryPath);
    for (const s of stores.values()) s.refresh();
    broadcastState();
    notifyVisiblePlugins();
    sendToast('已撤销上轮 AI 分类整理');
    return res;
  },

  async createNote({ name, html = false, categoryId = null, workspaceKey = null }) {
    const st = (workspaceKey && stores.get(workspaceKey)) || activeStore();
    if (!st.root) throw new Error('请先添加工作目录，再创建新文档。');
    const created = st.createNote({
      name,
      html,
      categoryId: categoryId ?? selectedCategoryId,
    });
    await workspace.open(created.filePath);
    if (!workspace.editMode) await workspace.setEditMode(true);
    broadcastState();
    notifyVisiblePlugins();
    return created;
  },

  saveCategory({ workspaceKey, id, parentId, name, icon, colorHex }) {
    const st = (workspaceKey && stores.get(workspaceKey)) || activeStore();
    const savedId = st.saveCategory({ id, parentId, name, icon, colorHex });
    selectedCategoryId = savedId;
    broadcastState();
    notifyVisiblePlugins();
    return savedId;
  },

  moveItems({ workspaceKey, itemIds, targetCategoryId }) {
    const st = (workspaceKey && stores.get(workspaceKey)) || activeStore();
    st.moveItems(itemIds, targetCategoryId);
    broadcastState();
    notifyVisiblePlugins();
  },

  moveCategory({ workspaceKey, categoryId, targetParentId }) {
    const st = (workspaceKey && stores.get(workspaceKey)) || activeStore();
    st.moveCategory(categoryId, targetParentId);
    broadcastState();
    notifyVisiblePlugins();
  },

  reorderCategory({ workspaceKey, categoryId, beforeId }) {
    const st = (workspaceKey && stores.get(workspaceKey)) || activeStore();
    st.reorderCategory(categoryId, beforeId);
    broadcastState();
    notifyVisiblePlugins();
  },

  async renameFile({ workspaceKey, itemId, newName }) {
    const st = (workspaceKey && stores.get(workspaceKey)) || activeStore();
    const item = st.rawData().files.find((f) => f.id === itemId);
    if (!item) throw new Error('文件不存在。');
    const wasOpen = workspace?.tabs.some((t) => sameFile(t.file, item.filePath));
    if (wasOpen) await workspace.closeTab(item.filePath);
    const renamed = st.renameFile(itemId, newName);
    if (wasOpen) await workspace.open(renamed.filePath);
    broadcastState();
    notifyVisiblePlugins();
    return renamed;
  },

  async openDoc({ file, addingPreview = false, target = null, edge = null }) {
    const resolved = path.resolve(file);
    if (!fs.existsSync(resolved)) {
      throw new Error(`找不到文件「${path.basename(resolved)}」，如已移动请右键选择「重新定位原文件…」。`);
    }
    const owner = ownerStoreOf(resolved);
    if (owner && owner.key !== activeWsKey) {
      activeWsKey = owner.key;
      settings.activeRoot = owner.root;
      persistSettings();
    }
    return workspace.open(resolved, { addingPreview, target, edge });
  },

  openOriginalDialog: (opts) => openOriginalDialog(opts || {}),
  importItemsDialog: (opts) => importItemsDialog(opts || {}),
  packageNotes: () => packageActiveWorkspace(),

  arrange({ preset }) {
    return workspace.arrange(preset);
  },
  showPreview({ file, slot, edge }) {
    return workspace.showPreview(file, slot, edge);
  },
  activatePreview({ file, point }) {
    return workspace.activatePreview(file, point);
  },
  closePreview({ slot }) {
    return workspace.closePreview(slot);
  },
  closeTab({ file }) {
    return workspace.closeTab(file);
  },
  showSource({ source }) {
    return workspace.showSource(source);
  },
  setEditMode({ enabled }) {
    return workspace.setEditMode(enabled);
  },
  resizeDivider({ divider, delta }) {
    return workspace.resizeDivider(divider, delta);
  },
  resetDivider({ nodeId }) {
    return workspace.resetDivider(nodeId);
  },
  setSourceWidth({ width }) {
    return workspace.setSourceWidth(width);
  },
  async saveCurrent() {
    await workspace.ensureCurrentSaved();
    broadcastState();
  },
  async reloadHtml() {
    if (workspace.publicState().dirty) {
      const ans = await dialog.showMessageBox(win, {
        type: 'question',
        title: '重新载入 HTML',
        message: '放弃未保存的修改，从磁盘重新载入 HTML？',
        buttons: ['取消', '重新载入'],
        cancelId: 0,
        defaultId: 1,
      });
      if (ans.response !== 1) return;
    }
    return workspace.reloadHtml();
  },
  openExtensions() {
    return workspace.openToolWindow('market');
  },
  openNoteSettings() {
    return workspace.openToolWindow('settings');
  },
  reloadEditor() {
    return workspace.reloadEditor();
  },
  referenceTab({ docId }) {
    referenceTabInAgent(docId);
  },

  // Plugins management
  async togglePlugin({ id }) {
    const plugin = pluginCatalog.plugins.find((p) => p.id === id);
    if (!plugin) throw new Error('找不到该插件。');
    if (activePluginSlots[plugin.slot] === id) {
      activePluginSlots[plugin.slot] = null;
      broadcastState();
      return;
    }
    activePluginSlots[plugin.slot] = id;
    broadcastState();
    await ensurePluginLoaded(plugin);
    notifyVisiblePlugins();
  },

  hidePlugin({ id }) {
    for (const slot of Object.keys(activePluginSlots)) {
      if (activePluginSlots[slot] === id) activePluginSlots[slot] = null;
    }
    broadcastState();
  },

  async reloadPlugin({ id }) {
    pluginCatalog.refresh();
    const plugin = pluginCatalog.plugins.find((p) => p.id === id);
    if (!plugin) return stopPlugin(id);
    const activeSlot = Object.keys(activePluginSlots).find((s) => activePluginSlots[s] === id);
    await stopPlugin(id, false);
    if (activeSlot) activePluginSlots[activeSlot] = id;
    await ensurePluginLoaded(plugin);
    broadcastState();
    notifyVisiblePlugins();
  },

  revealPath({ targetPath, selectFile = false }) {
    if (!targetPath) return;
    if (selectFile) shell.showItemInFolder(targetPath);
    else shell.openPath(targetPath);
  },

  // WebDAV IPC actions
  davAccounts: () => publicDavAccounts(),
  defaultDavParent,
  async createDavParent(options) {
    const { parent } = options;
    await runAccountSync('test', { ...options, newAccount: true });
    if (!parent || parent !== defaultDavParent()) {
      throw Error('默认文件夹已变化，请重新打开同步设置或选择其他文件夹。');
    }
    validateDavRoot(null, parent);
    fs.mkdirSync(parent);
    selectedParents.add(parent);
    return parent;
  },
  async chooseParent() {
    const res = await dialog.showOpenDialog(win, {
      title: '选择本地笔记文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const parent = fs.realpathSync(res.filePaths[0]);
    if (parent === path.parse(parent).root || [app.getPath('home'), profile].includes(parent)) {
      throw new Error('请选择专用的本地笔记文件夹。');
    }
    selectedParents.add(parent);
    return parent;
  },
  sync: ({ mode, options }) => runAccountSync(mode, options),
  syncDavNow({ id, password, scheduled }) {
    const account = settings.davAccounts[id];
    if (!account) throw Error('此账号已解除连接。');
    // A one-click sync can only use the scope and preferences stored by the main process.
    return runAccountSync(
      'both',
      { ...account, remember: Boolean(account.secret), password: account.secret || scheduled ? undefined : password },
      scheduled ? 'timer' : 'manual',
    );
  },
  setDavAuto({ id, enabled }) {
    if (busySync.has(id)) throw Error('正在同步，请稍后再试。');
    const account = settings.davAccounts[id];
    if (!account) throw Error('此账号已解除连接。');
    if (enabled && (!account.secret || !canSyncNow(account))) {
      throw Error('请先加密保存密码并确认双向同步。');
    }
    const previous = account.auto;
    account.auto = Boolean(enabled);
    try {
      persistSettings();
    } catch (err) {
      account.auto = previous;
      throw err;
    }
  },
  forgetDav({ id }) {
    if (busySync.has(id)) throw Error('同步运行中');
    delete settings.davAccounts[id];
    syncPreviews.clear();
    persistSettings();
    broadcastState();
  },
  showConflicts({ id }) {
    const st = stores.get(id);
    if (st?.root) shell.openPath(path.join(st.root, '.mdai', 'conflicts'));
  },

  // Native Popup Menus matching Mac SwiftUI menus
  popupMenu({ kind, payload = {} }) {
    let template = [];
    const st = (payload.workspaceKey && stores.get(payload.workspaceKey)) || activeStore();

    if (kind === 'workspaceMenu') {
      const history = listSidebarHistory([...stores.values()], turnRegistryPath);
      const canUndo = history.some((t) => t.summary.canUndo);
      template = [
        { label: '添加工作目录…', click: () => uiActions.addWorkspace() },
        ...(st.root ? [{ label: `新建和导入到 · ${titleForRoot(st.root)}`, enabled: false }] : []),
        ...[...stores.values()].map((s) => ({
          label: titleForRoot(s.root),
          submenu: [
            {
              label: '设为新建和导入位置',
              type: 'checkbox',
              checked: s.key === activeStore().key,
              click: () => uiActions.focusWorkspace({ key: s.key }),
            },
            { label: '在资源管理器中显示', click: () => shell.openPath(s.root) },
            { type: 'separator' },
            { label: '移除工作目录…', click: () => uiActions.removeWorkspace({ key: s.key }) },
          ],
        })),
        ...settings.roots
          .filter((r) => ![...stores.values()].some((s) => s.root.toLowerCase() === path.resolve(r).toLowerCase()))
          .map((missingPath) => ({
            label: `移除不可用目录 · ${missingPath}`,
            click: () => removeWorkspaceKey(wsKey(missingPath)),
          })),
        { type: 'separator' },
        ...(stores.size > 0
          ? [
              {
                label: '撤销上轮 AI 分类整理',
                enabled: canUndo,
                click: () => uiActions.undoLastAgentTurn(),
              },
              { label: '刷新全部工作目录', click: () => uiActions.refreshWorkspaces() },
            ]
          : []),
        {
          label: '打包笔记…',
          enabled: st.rawData().files.length > 0 || st.rawData().categories.length > 0,
          click: () => packageActiveWorkspace().catch(sendToast),
        },
        {
          label: '复制旧库到工作目录…',
          click: async () => {
            const res = await dialog.showOpenDialog(win, {
              title: '选择要迁入旧库的目标工作目录',
              properties: ['openDirectory', 'createDirectory'],
            });
            if (res.canceled || !res.filePaths[0]) return;
            const key = addWorkspaceDir(res.filePaths[0]);
            const target = stores.get(key);
            const loc = ensureLocalStore().rawData();
            for (const c of loc.categories) {
              try {
                target.saveCategory({ id: c.id, parentId: c.parentID, name: c.name, icon: c.icon, colorHex: c.colorHex });
              } catch {}
            }
            const existingFiles = loc.files.map((f) => f.filePath).filter((p) => fs.existsSync(p));
            if (existingFiles.length) target.importEntries(existingFiles, null);
            broadcastState();
            sendToast('已完成旧库复制迁移');
          },
        },
        { type: 'separator' },
        {
          label: '同步设置…',
          click: () => win.webContents.send('pw-open-dav', {}),
        },
      ];
    } else if (kind === 'sidebarPlusMenu') {
      template = [
        ...(st.root
          ? [
              {
                label: '新建 Markdown…',
                click: () => win.webContents.send('pw-prompt-action', { action: 'create', html: false }),
              },
              {
                label: '新建 HTML…',
                click: () => win.webContents.send('pw-prompt-action', { action: 'create', html: true }),
              },
              { type: 'separator' },
            ]
          : []),
        {
          label: '打开原文件…',
          click: () => openOriginalDialog({ categoryId: selectedCategoryId }).catch(sendToast),
        },
        {
          label: st.root ? '导入文件…' : '添加文件…',
          click: () => importItemsDialog({ categoryId: selectedCategoryId, chooseFolders: false }).catch(sendToast),
        },
        {
          label: '添加文件夹…',
          click: () => importItemsDialog({ categoryId: selectedCategoryId, chooseFolders: true }).catch(sendToast),
        },
        { type: 'separator' },
        {
          label: '新建分类…',
          click: () =>
            win.webContents.send('pw-edit-category', {
              workspaceKey: st.key,
              category: null,
              parent: null,
            }),
        },
      ];
    } else if (kind === 'treeContextMenu') {
      const { itemIds = [], categoryIds = [], singleItem = null, singleCategory = null } = payload;
      const isBatch = itemIds.length + categoryIds.length > 1;
      if (isBatch) {
        const tree = st.sidebarTree();
        const shortcuts = itemIds.filter((id) => tree.items.find((i) => i.id === id)?.isShortcut);
        const regularFiles = itemIds.filter((id) => !shortcuts.includes(id));
        template = [
          ...(itemIds.length
            ? [
                {
                  label: '移动到',
                  submenu: buildMoveToCategorySubmenu(st, (targetCat) => {
                    st.moveItems(itemIds, targetCat);
                    broadcastState();
                    notifyVisiblePlugins();
                  }),
                },
                { type: 'separator' },
              ]
            : []),
          ...(shortcuts.length
            ? [
                {
                  label: `移除所选入口（${shortcuts.length}）…`,
                  click: async () => {
                    const ans = await dialog.showMessageBox(win, {
                      type: 'warning',
                      message: `移除侧栏中的 ${shortcuts.length} 个入口？`,
                      detail: '原文件和已导入的副本都会保留。',
                      buttons: ['取消', '移除'],
                      cancelId: 0,
                    });
                    if (ans.response === 1) {
                      st.removeSelection({ itemIds: shortcuts });
                      broadcastState();
                      notifyVisiblePlugins();
                    }
                  },
                },
              ]
            : []),
          ...(regularFiles.length && st.root
            ? [
                {
                  label: `删除所选文件（${regularFiles.length}）…`,
                  click: async () => {
                    const ans = await dialog.showMessageBox(win, {
                      type: 'warning',
                      message: `将 ${regularFiles.length} 个库内文件移入回收站？`,
                      buttons: ['取消', '移入回收站'],
                      cancelId: 0,
                    });
                    if (ans.response === 1) {
                      for (const fid of regularFiles) {
                        const fObj = tree.items.find((i) => i.id === fid);
                        if (fObj && workspace?.tabs.some((t) => sameFile(t.file, fObj.filePath))) {
                          await workspace.closeTab(fObj.filePath);
                        }
                      }
                      await st.trashFiles(regularFiles, (fp) => shell.trashItem(fp));
                      broadcastState();
                      notifyVisiblePlugins();
                    }
                  },
                },
              ]
            : []),
          ...(categoryIds.length
            ? [
                {
                  label: `删除所选分类（${categoryIds.length}）…`,
                  click: async () => {
                    const ans = await dialog.showMessageBox(win, {
                      type: 'warning',
                      message: '删除所选分类？',
                      detail: '分类中的文件和入口会回到未分类列表，磁盘文件保留。',
                      buttons: ['取消', '删除'],
                      cancelId: 0,
                    });
                    if (ans.response === 1) {
                      st.removeSelection({ categoryIds });
                      broadcastState();
                      notifyVisiblePlugins();
                    }
                  },
                },
              ]
            : []),
        ];
      } else if (singleItem) {
        template = [
          {
            label: '移动到',
            submenu: buildMoveToCategorySubmenu(st, (targetCat) => {
              st.moveItems([singleItem.id], targetCat);
              broadcastState();
              notifyVisiblePlugins();
            }),
          },
          { type: 'separator' },
          {
            label: '在资源管理器中显示',
            click: () => shell.showItemInFolder(singleItem.filePath),
          },
          ...(singleItem.isShortcut
            ? [
                {
                  label: '导入副本到工作目录',
                  enabled: Boolean(st.root),
                  click: () => {
                    st.importShortcutCopy(singleItem.id);
                    broadcastState();
                    notifyVisiblePlugins();
                    sendToast('已导入副本，原文件入口已保留');
                  },
                },
                {
                  label: '重新定位原文件…',
                  click: async () => {
                    const r = await dialog.showOpenDialog(win, {
                      title: '重新定位原文件',
                      properties: ['openFile'],
                      filters: [{ name: 'Markdown 与 HTML', extensions: ['md', 'markdown', 'mdx', 'html', 'htm'] }],
                    });
                    if (!r.canceled && r.filePaths[0]) {
                      st.relocateItem(singleItem.id, r.filePaths[0]);
                      broadcastState();
                    }
                  },
                },
                {
                  label: '移除入口…',
                  click: async () => {
                    const ans = await dialog.showMessageBox(win, {
                      type: 'warning',
                      message: `移除「${singleItem.name}」的入口？`,
                      detail: '仅移除侧栏入口，磁盘原文件和已导入的副本都会保留。',
                      buttons: ['取消', '移除'],
                      cancelId: 0,
                    });
                    if (ans.response === 1) {
                      st.removeSelection({ itemIds: [singleItem.id] });
                      broadcastState();
                      notifyVisiblePlugins();
                    }
                  },
                },
              ]
            : st.root
              ? [
                  {
                    label: '改名…',
                    click: () =>
                      win.webContents.send('pw-prompt-action', {
                        action: 'rename',
                        workspaceKey: st.key,
                        item: singleItem,
                      }),
                  },
                  {
                    label: '删除库内文件…',
                    click: async () => {
                      const ans = await dialog.showMessageBox(win, {
                        type: 'warning',
                        message: `将「${singleItem.name}」移至回收站？`,
                        buttons: ['取消', '移入回收站'],
                        cancelId: 0,
                      });
                      if (ans.response === 1) {
                        if (workspace?.tabs.some((t) => sameFile(t.file, singleItem.filePath))) {
                          await workspace.closeTab(singleItem.filePath);
                        }
                        await st.trashFiles([singleItem.id], (fp) => shell.trashItem(fp));
                        broadcastState();
                        notifyVisiblePlugins();
                      }
                    },
                  },
                ]
              : [
                  {
                    label: '重新定位文件…',
                    click: async () => {
                      const r = await dialog.showOpenDialog(win, { properties: ['openFile'] });
                      if (!r.canceled && r.filePaths[0]) {
                        st.relocateItem(singleItem.id, r.filePaths[0]);
                        broadcastState();
                      }
                    },
                  },
                  {
                    label: '移除入口…',
                    click: () => {
                      st.removeSelection({ itemIds: [singleItem.id] });
                      broadcastState();
                    },
                  },
                ]),
        ];
      } else if (singleCategory) {
        template = [
          {
            label: '移动到',
            submenu: buildMoveToCategorySubmenu(st, (targetCat) => {
              try {
                st.moveCategory(singleCategory.id, targetCat);
                broadcastState();
                notifyVisiblePlugins();
              } catch (err) {
                sendToast(err);
              }
            }),
          },
          { type: 'separator' },
          {
            label: '打开原文件…',
            click: () => openOriginalDialog({ categoryId: singleCategory.id }).catch(sendToast),
          },
          {
            label: st.root ? '导入文件…' : '添加文件…',
            click: () => importItemsDialog({ categoryId: singleCategory.id, chooseFolders: false }).catch(sendToast),
          },
          {
            label: '添加文件夹…',
            click: () => importItemsDialog({ categoryId: singleCategory.id, chooseFolders: true }).catch(sendToast),
          },
          { type: 'separator' },
          {
            label: '新建子分类…',
            click: () =>
              win.webContents.send('pw-edit-category', {
                workspaceKey: st.key,
                category: null,
                parent: singleCategory,
              }),
          },
          {
            label: '编辑分类…',
            click: () =>
              win.webContents.send('pw-edit-category', {
                workspaceKey: st.key,
                category: singleCategory,
                parent: null,
              }),
          },
          { type: 'separator' },
          {
            label: '删除分类…',
            click: async () => {
              const ans = await dialog.showMessageBox(win, {
                type: 'warning',
                message: `删除分类「${singleCategory.name}」？`,
                detail: '该分支下的所有文件和原文件入口都会回到未分类列表，磁盘文件不受影响。',
                buttons: ['取消', '删除'],
                cancelId: 0,
              });
              if (ans.response === 1) {
                st.removeSelection({ categoryIds: [singleCategory.id] });
                if (selectedCategoryId === singleCategory.id) selectedCategoryId = null;
                broadcastState();
                notifyVisiblePlugins();
              }
            },
          },
        ];
      } else {
        template = [
          ...(st.root
            ? [
                {
                  label: '新建 Markdown…',
                  click: () => win.webContents.send('pw-prompt-action', { action: 'create', html: false }),
                },
                {
                  label: '新建 HTML…',
                  click: () => win.webContents.send('pw-prompt-action', { action: 'create', html: true }),
                },
                { type: 'separator' },
              ]
            : []),
          {
            label: '打开原文件…',
            click: () => openOriginalDialog({ categoryId: null }).catch(sendToast),
          },
          {
            label: st.root ? '导入文件…' : '添加文件…',
            click: () => importItemsDialog({ categoryId: null, chooseFolders: false }).catch(sendToast),
          },
          {
            label: '添加文件夹…',
            click: () => importItemsDialog({ categoryId: null, chooseFolders: true }).catch(sendToast),
          },
          {
            label: '新建分类…',
            click: () =>
              win.webContents.send('pw-edit-category', {
                workspaceKey: st.key,
                category: null,
                parent: null,
              }),
          },
        ];
      }
    } else if (kind === 'tabContextMenu') {
      const tab = workspace?.tabs.find((t) => sameFile(t.file, payload.file));
      if (!tab) return;
      const inPreview = workspace.layout.files.some((f) => sameFile(f, tab.file));
      const agentOpen = activePluginSlots['notes.sidebar.left'] === 'notes-agent';
      template = [
        ...(tab.supportsPreview && !inPreview
          ? [
              {
                label: '加入分屏预览',
                click: () => workspace.showPreview(tab.file).catch(sendToast),
              },
            ]
          : []),
        ...(tab.supportsPreview && agentOpen
          ? [
              {
                label: '引用到当前 AI 对话',
                click: () => referenceTabInAgent(tab.id),
              },
            ]
          : []),
        {
          label: '在资源管理器中显示',
          click: () => shell.showItemInFolder(tab.file),
        },
        { type: 'separator' },
        {
          label: '关闭标签',
          click: () => workspace.closeTab(tab.file).catch(sendToast),
        },
      ];
    } else if (kind === 'addPreviewMenu') {
      const slot = payload.slot || null;
      const available = (workspace?.tabs || []).filter(
        (t) => t.supportsPreview && !workspace.layout.files.some((f) => sameFile(f, t.file)),
      );
      template = [
        ...available.map((t) => ({
          label: t.name,
          click: () => workspace.showPreview(t.file, slot).catch(sendToast),
        })),
        ...(available.length ? [{ type: 'separator' }] : []),
        {
          label: '打开原文件…',
          click: () => openOriginalDialog({ categoryId: selectedCategoryId, addingPreview: true, targetSlot: slot }).catch(sendToast),
        },
      ];
    } else if (kind === 'workspaceToolsMenu') {
      template = [
        { label: '笔记设置…', click: () => workspace.openToolWindow('settings').catch(sendToast) },
        { label: '重载笔记编辑器', click: () => workspace.reloadEditor().catch(sendToast) },
        { type: 'separator' },
        { label: '打包笔记…', click: () => packageActiveWorkspace().catch(sendToast) },
        {
          label: '同步设置…',
          click: () => win.webContents.send('pw-open-dav', {}),
        },
        { type: 'separator' },
        {
          label: '外观',
          submenu: [
            {
              label: '跟随系统',
              type: 'radio',
              checked: nativeTheme.themeSource === 'system',
              click: () => uiActions.setTheme('system'),
            },
            {
              label: '浅色',
              type: 'radio',
              checked: nativeTheme.themeSource === 'light',
              click: () => uiActions.setTheme('light'),
            },
            {
              label: '深色',
              type: 'radio',
              checked: nativeTheme.themeSource === 'dark',
              click: () => uiActions.setTheme('dark'),
            },
          ],
        },
      ];
    } else if (kind === 'pluginIconMenu') {
      const p = pluginCatalog.plugins.find((x) => x.id === payload.id);
      if (!p) return;
      template = [
        { label: '在资源管理器中显示', click: () => shell.showItemInFolder(p.directory) },
        ...(openedPlugins.has(p.id)
          ? [{ label: '退出插件', click: () => stopPlugin(p.id).catch(sendToast) }]
          : []),
      ];
    } else if (kind === 'pluginManageMenu') {
      const snap = pluginCatalog.publicSnapshot();
      template = [
        {
          label: '添加插件目录…',
          click: async () => {
            const r = await dialog.showOpenDialog(win, {
              title: '添加笔记插件',
              message: '选择包含 manifest.json 的插件目录。',
              properties: ['openDirectory'],
            });
            if (!r.canceled && r.filePaths[0]) {
              try {
                pluginCatalog.importDirectory(r.filePaths[0]);
                broadcastState();
              } catch (err) {
                dialog.showErrorBox('笔记插件', err.message);
              }
            }
          },
        },
        {
          label: '打开插件文件夹',
          click: () => {
            fs.mkdirSync(snap.userDirectory, { recursive: true });
            shell.openPath(snap.userDirectory);
          },
        },
        {
          label: '重新扫描插件',
          click: () => {
            pluginCatalog.refresh();
            broadcastState();
          },
        },
        ...(snap.registeredDirectories.length
          ? [
              {
                label: '移除目录链接',
                submenu: snap.registeredDirectories.map((dir) => ({
                  label: path.basename(dir),
                  click: async () => {
                    pluginCatalog.removeDirectory(dir);
                    for (const id of [...openedPlugins.keys()]) {
                      if (!pluginCatalog.plugins.some((p) => p.id === id)) await stopPlugin(id, false);
                    }
                    broadcastState();
                  },
                })),
              },
            ]
          : []),
        ...(snap.problems.length
          ? [
              { type: 'separator' },
              {
                label: '查看加载错误',
                click: () =>
                  dialog.showErrorBox(
                    '插件加载错误',
                    snap.problems.map((p) => `${p.name}  ${p.message}`).join('\n'),
                  ),
              },
            ]
          : []),
      ];
    }

    if (template.length) {
      Menu.buildFromTemplate(template).popup({ window: win });
    }
  },
};

ipcMain.handle('do', async (e, method, data) => {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return null;
  if (e.senderFrame !== win.webContents.mainFrame || !Object.hasOwn(uiActions, method)) {
    throw new Error('未授权的操作：' + method);
  }
  return uiActions[method](data || {});
});

// ---------------- App Lifecycle & Startup ----------------
function extractCliNoteFiles(argv) {
  return argv
    .slice(1)
    .filter((arg) => !arg.startsWith('-') && ORIGINAL_EXTENSIONS.has(path.extname(arg).toLowerCase()))
    .map((arg) => path.resolve(arg))
    .filter((p) => fs.existsSync(p) && fs.statSync(p).isFile());
}

const isSmokeTest = process.argv.includes('--pw-test');
const gotLock = isSmokeTest ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', async (_event, argv) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
      for (const file of extractCliNoteFiles(argv)) {
        if (!ownerStoreOf(file)) activeStore().addShortcut(file, null);
        await workspace?.open(file).catch(() => {});
      }
      broadcastState();
    }
  });

  app
    .whenReady()
    .then(async () => {
      if (settings.theme && ['system', 'light', 'dark'].includes(settings.theme)) {
        nativeTheme.themeSource = settings.theme;
      }
      nativeTheme.on('updated', () => broadcastState());

      for (const root of settings.roots) {
        if (fs.existsSync(root)) {
          try {
            addWorkspaceDir(root, { restoring: true });
          } catch {}
        }
      }
      if (settings.activeRoot && stores.has(wsKey(settings.activeRoot))) {
        activeWsKey = wsKey(settings.activeRoot);
      } else if (stores.size > 0) {
        activeWsKey = stores.keys().next().value;
      } else if (isSmokeTest) {
        const defaultSmokeDir = path.join(profile, '笔记');
        fs.mkdirSync(defaultSmokeDir, { recursive: true });
        addWorkspaceDir(defaultSmokeDir);
      } else {
        ensureLocalStore();
      }

      pluginCatalog.refresh();
      Menu.setApplicationMenu(null);

      win = new BrowserWindow({
        width: 1360,
        height: 860,
        minWidth: 900,
        minHeight: 560,
        title: 'PageWeave',
        icon: path.resolve(__dirname, '../Resources/AppIcon.png'),
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          preload: path.join(__dirname, 'preload.cjs'),
        },
      });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

      workspace = new PageWorkspaceController({
        win,
        profileDir: profile,
        onStateChange: () => {
          broadcastState();
          notifyVisiblePlugins();
        },
        onPassthroughMouse: (payload) => {
          win?.webContents.send('pw-passthrough', payload);
        },
        onOpenLinkedFile: async (linkedPath, position, copyToWorkspace) => {
          try {
            const real = fs.realpathSync(linkedPath);
            let target = real;
            if (copyToWorkspace && activeStore().root) {
              await workspace.ensureCurrentSaved();
              const imp = activeStore().importEntries([real], null);
              if (imp.files?.[0]) target = imp.files[0];
            } else {
              const owner = ownerStoreOf(real);
              if (owner) {
                activeWsKey = owner.key;
              } else {
                activeStore().addShortcut(real, null);
              }
            }
            await workspace.open(target, { position });
            broadcastState();
            notifyVisiblePlugins();
          } catch (err) {
            sendToast(err);
          }
        },
      });

      win.on('close', (e) => {
        if (!allowClose && !win.webContents.isCrashed()) {
          e.preventDefault();
          if (busySync.size > 0) {
            sendToast('请等待 WebDAV 同步完成后再退出。');
            return;
          }
          (async () => {
            try {
              await workspace.flushAllSaves();
              allowClose = true;
              win.close();
            } catch (err) {
              dialog.showErrorBox('保存失败', err.message);
            }
          })();
        }
      });

      win.on('closed', async () => {
        for (const id of [...openedPlugins.keys()]) await stopPlugin(id, false);
        workspace?.destroy();
        for (const s of stores.values()) s.close();
        localStore?.close();
        await stopNotesService();
      });

      await win.loadFile(path.join(__dirname, 'index.html'));

      for (const file of extractCliNoteFiles(process.argv)) {
        if (!ownerStoreOf(file)) activeStore().addShortcut(file, null);
        await workspace.open(file).catch(() => {});
      }
      broadcastState();

      if (isSmokeTest && fs.existsSync(path.join(__dirname, 'smoke.cjs')) && path.basename(profile).startsWith('smoke-')) {
        require('./smoke.cjs')(win, { uiActions, workspace, stores, openedPlugins, activePluginSlots, selectedParents }, profile);
      }
    })
    .catch((err) => {
      console.error(err);
      app.exit(1);
    });
}
