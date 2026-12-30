const fs = require('node:fs');
const path = require('node:path');

const VALID_SLOTS = new Set(['notes.sidebar.left', 'notes.sidebar.right']);
const VALID_PERMISSIONS = new Set([
  'notes.workspaceFiles',
  'notes.create',
  'notes.readSelection',
  'notes.replaceSelection',
  'notes.readActive',
]);

function safeChildFile(relPath, directory, allowedExts) {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.startsWith('/') ||
    relPath.startsWith('~') ||
    relPath.includes('\\') ||
    /[\x00-\x1f]/.test(relPath) ||
    relPath.split('/').some((p) => !p || p === '.' || p === '..')
  ) {
    return null;
  }
  const dirReal = fs.realpathSync(directory);
  const full = path.join(dirReal, ...relPath.split('/'));
  const lst = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
  const fullReal = fs.realpathSync(full);
  if (!fullReal.toLowerCase().startsWith((dirReal + path.sep).toLowerCase())) return null;
  const ext = path.extname(fullReal).replace(/^\./, '').toLowerCase();
  return allowedExts.has(ext) ? fullReal : null;
}

function validServiceRoute(route) {
  if (
    typeof route !== 'string' ||
    !route.startsWith('/') ||
    route.startsWith('//') ||
    route.includes('\\') ||
    route.includes('?') ||
    route.includes('#') ||
    /[\x00-\x1f]/.test(route)
  ) {
    return false;
  }
  return !route.split('/').some((p) => p === '.' || p === '..');
}

function readPluginManifest(dirPath, legacyScripts = false) {
  const dirReal = fs.realpathSync(dirPath);
  const manifestPath = safeChildFile('manifest.json', dirReal, new Set(['json']));
  if (!manifestPath) throw new Error('找不到可读取的 manifest.json。');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error('manifest.json 格式无效：' + err.message);
  }
  if (manifest.apiVersion !== 1) {
    throw new Error(`此插件要求接口版本 ${manifest.apiVersion}，当前支持版本 1。`);
  }
  const slot = manifest.slot || 'notes.sidebar.right';
  if (!VALID_SLOTS.has(slot)) {
    throw new Error('插件侧栏位置无效，请使用 notes.sidebar.left 或 notes.sidebar.right。');
  }
  const id = manifest.id || (legacyScripts ? 'notes-scripts' : '');
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id)) {
    throw new Error('插件 ID 需要以小写字母或数字开头。');
  }
  const name = String(manifest.name || (legacyScripts ? '笔记脚本' : '')).trim();
  if (!name) throw new Error('插件需要提供名称。');

  let service = null;
  let localEntryPath = null;
  if (manifest.service) {
    if (manifest.service.runtime !== 'node') {
      throw new Error('目前支持使用 Node.js 运行插件服务。');
    }
    const serviceEntry = safeChildFile(manifest.service.entry, dirReal, new Set(['js', 'mjs']));
    if (!serviceEntry) throw new Error('服务入口必须是插件目录内可读取的 JavaScript 文件。');
    if (!validServiceRoute(manifest.entry)) {
      throw new Error('界面入口必须是本地服务内的绝对路径，例如 / 或 /panel。');
    }
    service = { runtime: 'node', entry: manifest.service.entry, entryPath: serviceEntry };
  } else {
    localEntryPath = safeChildFile(manifest.entry, dirReal, new Set(['html']));
    if (!localEntryPath) throw new Error('界面入口必须是插件目录内可读取的 HTML 文件。');
  }

  const rawPerms = Array.isArray(manifest.permissions)
    ? manifest.permissions
    : legacyScripts
      ? ['notes.create', 'notes.readSelection', 'notes.replaceSelection']
      : [];
  const permissions = rawPerms.filter((p) => VALID_PERMISSIONS.has(p));

  const iconExts = new Set(['png', 'svg']);
  const iconFile = manifest.iconAsset ? safeChildFile(manifest.iconAsset, dirReal, iconExts) : null;
  const darkIconFile = manifest.iconAssetDark ? safeChildFile(manifest.iconAssetDark, dirReal, iconExts) : null;

  const toDataUri = (f) => {
    if (!f) return null;
    const ext = path.extname(f).toLowerCase();
    const mime = ext === '.svg' ? 'image/svg+xml' : 'image/png';
    return `data:${mime};base64,${fs.readFileSync(f).toString('base64')}`;
  };

  const minWidth = id === 'notes-agent' ? 280 : 195;
  const maxWidth = id === 'notes-agent' ? 2400 : 640;
  const preferredWidth = Math.min(maxWidth, Math.max(minWidth, Number(manifest.preferredWidth || 260)));

  return {
    id,
    name,
    slot,
    icon: String(manifest.icon || 'puzzlepiece.extension').trim(),
    iconDataUrl: toDataUri(iconFile),
    darkIconDataUrl: toDataUri(darkIconFile),
    preferredWidth,
    minWidth,
    maxWidth,
    directory: dirReal,
    entry: manifest.entry,
    localEntryPath,
    service,
    permissions,
    bundled: false,
  };
}

class PluginCatalog {
  constructor({ builtInDir, userPluginsDir, getRegisteredDirs, setRegisteredDirs }) {
    this.builtInDir = builtInDir;
    this.userPluginsDir = userPluginsDir;
    this.getRegisteredDirs = getRegisteredDirs;
    this.setRegisteredDirs = setRegisteredDirs;
    this.plugins = [];
    this.problems = [];
  }

  refresh() {
    fs.mkdirSync(this.userPluginsDir, { recursive: true });
    const candidates = [];

    const scanChildren = (parentDir, isBuiltIn = false) => {
      if (!parentDir || !fs.existsSync(parentDir)) return;
      for (const d of fs.readdirSync(parentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (d.name.startsWith('.')) continue;
        const full = path.join(parentDir, d.name);
        if (fs.existsSync(path.join(full, 'manifest.json'))) {
          candidates.push({
            dir: full,
            legacy: isBuiltIn && d.name === 'NotesScripts',
            bundled: isBuiltIn,
          });
        }
      }
    };

    scanChildren(this.builtInDir, true);
    scanChildren(this.userPluginsDir, false);
    for (const dir of this.getRegisteredDirs()) {
      candidates.push({ dir, legacy: false, bundled: false });
    }

    const byId = new Map();
    const errorsByDir = new Map();

    for (const c of candidates) {
      let folder = c.dir;
      try {
        folder = fs.realpathSync(c.dir);
        const plugin = readPluginManifest(folder, c.legacy);
        plugin.bundled = c.bundled && plugin.id === 'notes-agent';
        byId.set(plugin.id, plugin);
        errorsByDir.delete(folder);
      } catch (err) {
        errorsByDir.set(folder, { directory: folder, name: path.basename(folder), message: err.message });
      }
    }

    this.plugins = [...byId.values()].sort((a, b) => {
      const cmp = a.name.localeCompare(b.name, 'zh-Hans');
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });
    this.problems = [...errorsByDir.values()];
    return this.publicSnapshot();
  }

  importDirectory(dirPath) {
    const folder = fs.realpathSync(dirPath);
    readPluginManifest(folder, false);
    const current = this.getRegisteredDirs().filter((d) => d.toLowerCase() !== folder.toLowerCase());
    this.setRegisteredDirs([...current, folder]);
    return this.refresh();
  }

  removeDirectory(dirPath) {
    const target = path.resolve(dirPath).toLowerCase();
    this.setRegisteredDirs(this.getRegisteredDirs().filter((d) => path.resolve(d).toLowerCase() !== target));
    return this.refresh();
  }

  publicSnapshot() {
    return {
      plugins: this.plugins.map((p) => ({
        id: p.id,
        name: p.name,
        slot: p.slot,
        icon: p.icon,
        iconDataUrl: p.iconDataUrl,
        darkIconDataUrl: p.darkIconDataUrl,
        preferredWidth: p.preferredWidth,
        minWidth: p.minWidth,
        maxWidth: p.maxWidth,
        directory: p.directory,
        bundled: p.bundled,
      })),
      registeredDirectories: this.getRegisteredDirs(),
      problems: this.problems,
      userDirectory: this.userPluginsDir,
    };
  }
}

module.exports = {
  PluginCatalog,
  readPluginManifest,
};
