const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { DatabaseSync } = require('node:sqlite');
const {
  rewriteMarkdownAttachments,
} = require('../Sources/NotesManagerFeature/markdown-attachments.js');

const APPLE_EPOCH_OFFSET = 978307200; // Seconds between 1970-01-01 and 2001-01-01
const appleNow = () => Date.now() / 1000 - APPLE_EPOCH_OFFSET;
const appleToDate = (sec) => new Date((Number(sec) + APPLE_EPOCH_OFFSET) * 1000);
const upperUUID = () => randomUUID().toUpperCase();

const ORIGINAL_EXTENSIONS = new Set(['.md', '.markdown', '.mdx', '.html', '.htm']);
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx']);

const HISTORY_COLUMNS = {
  categories: ['id', 'parent', 'name', 'name_key', 'icon', 'color', 'position', 'created', 'updated'],
  files: ['id', 'path', 'category'],
  shortcuts: ['id', 'path', 'category'],
};

function canonicalPath(p) {
  return fs.realpathSync(p);
}

function wsKey(rootPath) {
  const clean = path.resolve(rootPath);
  const digest = createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 20);
  return 'ws-' + digest;
}

function validNoteName(input, ext = 'md') {
  if (typeof input !== 'string') throw new Error('请输入有效的文件名。');
  const trimmed = input.trim();
  const cleanExt = ext.replace(/^\./, '');
  const stem =
    cleanExt && trimmed.toLowerCase().endsWith('.' + cleanExt.toLowerCase())
      ? trimmed.slice(0, -(cleanExt.length + 1))
      : trimmed;
  if (
    !stem ||
    stem.startsWith('.') ||
    stem.endsWith('.') ||
    stem.endsWith(' ') ||
    /[<>:"/\\|?*\x00-\x1f]/.test(stem) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem.split('.')[0])
  ) {
    throw new Error('请输入有效的文件名。');
  }
  return cleanExt ? `${stem}.${cleanExt}` : stem;
}

function relativeInRoot(root, file) {
  const cleanRoot = path.resolve(root);
  const cleanFile = path.resolve(file);
  const rel = path.relative(cleanRoot, cleanFile);
  if (
    !rel ||
    path.isAbsolute(rel) ||
    rel.startsWith('..') ||
    rel.split(path.sep).some((p) => !p || p === '.' || p === '..')
  ) {
    throw new Error('文件不在当前工作目录内。');
  }
  const forward = rel.split(path.sep).join('/');
  if (forward.toLowerCase() === '.mdai' || forward.toLowerCase().startsWith('.mdai/')) {
    throw new Error('不能访问内部索引目录。');
  }
  return forward;
}

function uniquePath(directory, fileName) {
  const parsed = path.parse(fileName);
  const existing = new Set(
    fs.existsSync(directory)
      ? fs.readdirSync(directory).map((n) => n.normalize('NFC').toLowerCase())
      : [],
  );
  let candidate = fileName;
  let n = 2;
  while (existing.has(candidate.normalize('NFC').toLowerCase())) {
    candidate = `${parsed.name} (${n})${parsed.ext}`;
    n += 1;
  }
  return path.join(directory, candidate);
}

function rowJsonExpr(cols, prefix = '') {
  const parts = cols.map((c) =>
    c === 'created' || c === 'updated' ? `printf('%!.26g',${prefix}${c})` : `${prefix}${c}`,
  );
  return `json_array(${parts.join(',')})`;
}

function rewriteCopiedMarkdownAttachments(sourceFile, targetFile, rootDir, copiesMap, createdList, copyLinked) {
  const ext = path.extname(sourceFile).toLowerCase();
  if (!MARKDOWN_EXTENSIONS.has(ext)) return [];
  const bytes = fs.readFileSync(targetFile);
  if (!isUtf8(bytes)) return [];
  const markdown = bytes.toString('utf8');
  const parentDir = path.dirname(targetFile);
  let assetsDir = null;
  const localAdded = new Map();
  const linkedNotes = [];

  try {
    const rewritten = rewriteMarkdownAttachments(markdown, (reference) => {
      let resolved;
      try {
        resolved = path.resolve(path.dirname(sourceFile), decodeURIComponent(reference));
      } catch {
        resolved = path.resolve(path.dirname(sourceFile), reference);
      }
      const st = fs.statSync(resolved, { throwIfNoEntry: false });
      if (!st || (!st.isFile() && !(copyLinked && st.isDirectory()))) return null;
      const original = canonicalPath(resolved);
      let inWorkspace = false;
      try {
        relativeInRoot(rootDir, original);
        inWorkspace = true;
      } catch {
        inWorkspace = false;
      }
      if (st.isDirectory()) {
        const dest = inWorkspace ? path.relative(parentDir, original) || '.' : original;
        return dest.split(path.sep).join('/');
      }
      let copy = copiesMap.get(original) || localAdded.get(original);
      if (!copy) {
        if (inWorkspace) {
          copy = original;
        } else if (MARKDOWN_EXTENSIONS.has(path.extname(original).toLowerCase())) {
          if (!copyLinked) return null;
          copy = uniquePath(rootDir, path.basename(original));
          fs.copyFileSync(original, copy, fs.constants.COPYFILE_EXCL);
          createdList.push(copy);
          copiesMap.set(original, copy);
          linkedNotes.push([original, copy]);
        } else {
          if (!assetsDir) {
            assetsDir = uniquePath(parentDir, `${path.parse(targetFile).name}.assets`);
            fs.mkdirSync(assetsDir);
          }
          copy = uniquePath(assetsDir, path.basename(original));
          fs.copyFileSync(original, copy, fs.constants.COPYFILE_EXCL);
          localAdded.set(original, copy);
        }
      }
      return path.relative(parentDir, copy).split(path.sep).join('/');
    });
    if (rewritten !== markdown) fs.writeFileSync(targetFile, rewritten, 'utf8');
    if (assetsDir) createdList.push(assetsDir);
    for (const [orig, dest] of localAdded) copiesMap.set(orig, dest);
    return linkedNotes;
  } catch (err) {
    if (assetsDir) fs.rmSync(assetsDir, { recursive: true, force: true });
    throw err;
  }
}

class NotesStore {
  constructor({ root = null, sqlitePath, legacyJsonPath = null, turnRegistryPath = null }) {
    this.root = root ? canonicalPath(root) : null;
    this.key = this.root ? wsKey(this.root) : 'local';
    this.workspaceID = upperUUID();
    this.revision = 0;
    this.sqlitePath = sqlitePath;
    this.legacyJsonPath = legacyJsonPath;
    this.turnRegistryPath = turnRegistryPath;

    if (this.root) {
      const metaDir = path.join(this.root, '.mdai');
      for (const p of [metaDir, this.sqlitePath]) {
        if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error('工作目录索引不能是符号链接。');
        }
      }
      fs.mkdirSync(metaDir, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(this.sqlitePath), { recursive: true });
    }

    const isNewFile = !fs.existsSync(this.sqlitePath);
    this.db = new DatabaseSync(this.sqlitePath);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    this._initSchema(isNewFile);
    if (this.root) {
      if (isNewFile) this.importFromCatalogIfPresent();
      this.refresh();
    }
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  _bump() {
    this.revision += 1;
    if (this.root && fs.existsSync(path.join(this.root, '.mdai', 'catalog.json'))) {
      try {
        this.exportToCatalog();
      } catch {}
    }
  }

  versionToken() {
    return `${this.workspaceID}-${this.revision}`;
  }

  _initSchema() {
    this._tx(() => {
      const uv = this.db.prepare('PRAGMA user_version').get().user_version;
      if (uv === 0) {
        this.db.exec(`
          CREATE TABLE categories(
            id TEXT PRIMARY KEY NOT NULL,
            parent TEXT REFERENCES categories(id) DEFERRABLE INITIALLY DEFERRED,
            name TEXT NOT NULL,
            name_key TEXT NOT NULL,
            icon TEXT NOT NULL,
            color TEXT,
            position INTEGER NOT NULL,
            created REAL NOT NULL,
            updated REAL NOT NULL
          );
          CREATE INDEX categories_parent_name ON categories(parent, name_key);
          CREATE TABLE files(
            id TEXT PRIMARY KEY NOT NULL,
            path TEXT NOT NULL UNIQUE,
            category TEXT REFERENCES categories(id) DEFERRABLE INITIALLY DEFERRED
          );
          CREATE INDEX files_category ON files(category);
          PRAGMA user_version = 1;
        `);
        if (!this.root && this.legacyJsonPath && fs.existsSync(this.legacyJsonPath)) {
          try {
            const legacy = JSON.parse(fs.readFileSync(this.legacyJsonPath, 'utf8'));
            for (const c of legacy.categories || []) {
              const id = String(c.id).toUpperCase();
              const t = appleNow();
              this.db
                .prepare('INSERT INTO categories VALUES (?,?,?,?,?,?,?,?,?)')
                .run(
                  id,
                  c.parentID ? String(c.parentID).toUpperCase() : null,
                  c.name,
                  String(c.name).normalize('NFC'),
                  c.icon || 'folder',
                  c.colorHex || null,
                  c.sortOrder ?? 0,
                  t,
                  t,
                );
            }
            for (const f of legacy.files || []) {
              const fp = f.fileURL ? (f.fileURL.startsWith('file://') ? new URL(f.fileURL).pathname : f.fileURL) : f.path;
              if (fp) {
                this.db
                  .prepare('INSERT INTO files VALUES (?,?,?) ON CONFLICT(path) DO NOTHING')
                  .run(
                    String(f.id || upperUUID()).toUpperCase(),
                    path.resolve(fp),
                    f.categoryID ? String(f.categoryID).toUpperCase() : null,
                  );
              }
            }
          } catch {}
        }
      } else if (uv !== 1) {
        throw new Error('笔记索引版本不受支持。');
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS shortcuts(
          id TEXT PRIMARY KEY NOT NULL,
          path TEXT NOT NULL UNIQUE,
          category TEXT REFERENCES categories(id) ON DELETE SET NULL
        );
      `);
    });
  }

  _nextPosition() {
    const row = this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM categories').get();
    return Number(row?.next ?? 0);
  }

  _checkTarget(id) {
    if (id != null) {
      const row = this.db.prepare('SELECT 1 FROM categories WHERE id = ?').get(id);
      if (!row) throw new Error('目标分类已不存在。');
    }
  }

  _checkCategoryName(name, parentId, excludeId = null) {
    const nameKey = name.normalize('NFC');
    const clash = this.db
      .prepare('SELECT 1 FROM categories WHERE parent IS ? AND name_key = ? AND id IS NOT ?')
      .get(parentId ?? null, nameKey, excludeId ?? null);
    if (clash) throw new Error(`同一级已存在名为「${name}」的分类。`);
    return nameKey;
  }

  _isRegularNonSymlink(filePath) {
    try {
      const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
      const real = canonicalPath(filePath);
      return process.platform === 'win32'
        ? real.normalize('NFC').toLowerCase() === path.resolve(filePath).normalize('NFC').toLowerCase()
        : real.normalize('NFC') === path.resolve(filePath).normalize('NFC');
    } catch {
      return false;
    }
  }

  refresh() {
    if (!this.root) return;
    let changed = false;
    this._tx(() => {
      const rows = this.db.prepare('SELECT id, path FROM files').all();
      const knownLower = new Set();
      for (const r of rows) {
        let valid = false;
        let full = '';
        try {
          if (
            r.path &&
            !r.path.startsWith('.mdai/') &&
            r.path.split('/').every((s) => s && s !== '.' && s !== '..')
          ) {
            full = path.join(this.root, ...r.path.split('/'));
            valid = this._isRegularNonSymlink(full);
          }
        } catch {
          valid = false;
        }
        if (!valid) {
          this.db.prepare('DELETE FROM files WHERE id = ?').run(r.id);
          changed = true;
        } else {
          knownLower.add(
            process.platform === 'win32' ? r.path.normalize('NFC').toLowerCase() : r.path.normalize('NFC'),
          );
        }
      }

      for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isFile()) continue;
        const full = path.join(this.root, entry.name);
        if (!this._isRegularNonSymlink(full)) continue;
        const rel = entry.name;
        const k = process.platform === 'win32' ? rel.normalize('NFC').toLowerCase() : rel.normalize('NFC');
        if (!knownLower.has(k)) {
          this.db.prepare('INSERT INTO files VALUES (?,?,?) ON CONFLICT(path) DO NOTHING').run(upperUUID(), rel, null);
          knownLower.add(k);
          changed = true;
        }
      }
    });
    if (changed) this.revision += 1;
  }

  rawData() {
    const categories = this.db
      .prepare(
        'SELECT id, parent AS parentID, name, icon, color AS colorHex, position AS sortOrder, created, updated FROM categories ORDER BY position, id',
      )
      .all()
      .map((c) => ({
        id: c.id,
        name: c.name,
        parentID: c.parentID || null,
        icon: c.icon || 'folder',
        colorHex: c.colorHex || null,
        sortOrder: Number(c.sortOrder),
        createdAt: appleToDate(c.created).toISOString(),
        updatedAt: appleToDate(c.updated).toISOString(),
      }));

    const files = this.db
      .prepare('SELECT id, path, category AS categoryID FROM files ORDER BY rowid')
      .all()
      .map((f) => {
        const absPath = this.root ? path.join(this.root, ...f.path.split('/')) : f.path;
        return {
          id: f.id,
          rel: this.root ? f.path : path.basename(f.path),
          filePath: absPath,
          name: path.basename(absPath),
          categoryID: f.categoryID || null,
          isShortcut: false,
          missing: !fs.existsSync(absPath),
        };
      });

    const shortcuts = this.db
      .prepare('SELECT id, path, category AS categoryID FROM shortcuts ORDER BY rowid')
      .all()
      .map((s) => ({
        id: s.id,
        rel: s.path,
        filePath: s.path,
        name: path.basename(s.path),
        categoryID: s.categoryID || null,
        isShortcut: true,
        missing: !fs.existsSync(s.path),
      }));

    return { categories, files, shortcuts, allItems: [...files, ...shortcuts] };
  }

  sidebarTree() {
    const { categories, files, shortcuts } = this.rawData();
    const catById = new Map(categories.map((c) => [c.id, c]));

    // Match Mac NotesTreeSnapshot.sidebarContents(in: workspace)
    let visibleFiles = files;
    let visibleCatIds = new Set(categories.map((c) => c.id));

    if (this.root) {
      const folderCats = new Set();
      const rootFileCats = new Set();
      const rootFiles = [];
      for (const f of files) {
        const parts = f.rel.split('/');
        if (parts.length === 1) {
          rootFiles.push(f);
          if (f.categoryID) rootFileCats.add(f.categoryID);
        } else {
          // Check if ancestor categories are plain auto-generated folder categories
          let parentId = f.categoryID;
          let matchedFolderChain = false;
          for (let i = parts.length - 2; i >= 0; i--) {
            const c = parentId ? catById.get(parentId) : null;
            if (!c || c.name.normalize('NFC').toLowerCase() !== parts[i].normalize('NFC').toLowerCase()) break;
            if ((!c.icon || c.icon === 'folder') && !c.colorHex) {
              folderCats.add(c.id);
              matchedFolderChain = true;
            }
            parentId = c.parentID;
          }
          // If a nested Markdown/HTML file was explicitly categorized (e.g. via WebDAV catalog), keep it visible
          if (!matchedFolderChain && f.categoryID && ORIGINAL_EXTENSIONS.has(path.extname(f.name).toLowerCase())) {
            rootFiles.push(f);
            rootFileCats.add(f.categoryID);
          }
        }
      }
      for (const s of shortcuts) {
        if (s.categoryID) rootFileCats.add(s.categoryID);
      }
      visibleCatIds = new Set();
      const seed = categories
        .map((c) => c.id)
        .filter((id) => !folderCats.has(id) || rootFileCats.has(id));
      const stack = [...seed];
      while (stack.length) {
        const id = stack.pop();
        if (!id || visibleCatIds.has(id)) continue;
        const c = catById.get(id);
        if (!c) continue;
        visibleCatIds.add(id);
        if (c.parentID) stack.push(c.parentID);
      }
      visibleFiles = rootFiles;
    }

    const visibleCategories = categories.filter((c) => visibleCatIds.has(c.id));
    const visibleItems = [...visibleFiles, ...shortcuts].sort((a, b) => {
      const cmp = a.name.localeCompare(b.name, 'zh-Hans', { numeric: true, sensitivity: 'base' });
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });

    const categoryChildren = new Map();
    for (const c of visibleCategories) {
      const p = c.parentID || null;
      if (!categoryChildren.has(p)) categoryChildren.set(p, []);
      categoryChildren.get(p).push(c);
    }
    for (const list of categoryChildren.values()) {
      list.sort((a, b) => (a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : a.id.localeCompare(b.id)));
    }

    const itemChildren = new Map();
    for (const item of visibleItems) {
      const p = item.categoryID && visibleCatIds.has(item.categoryID) ? item.categoryID : null;
      if (!itemChildren.has(p)) itemChildren.set(p, []);
      itemChildren.get(p).push(item);
    }

    return {
      key: this.key,
      root: this.root,
      name: this.root ? path.basename(this.root) : '本地笔记库',
      version: this.versionToken(),
      revision: this.revision,
      categories: visibleCategories,
      items: visibleItems,
      catById,
      categoryChildren,
      itemChildren,
    };
  }

  startAgentTurn(turnId, operation) {
    if (!this.root) throw new Error('请选择工作目录。');
    const turnStr = String(turnId).toUpperCase();
    if (this.turnRegistryPath) {
      const attached = this.db
        .prepare('PRAGMA database_list')
        .all()
        .some((d) => d.name === 'turn_registry');
      if (!attached) {
        fs.mkdirSync(path.dirname(this.turnRegistryPath), { recursive: true });
        this.db.prepare('ATTACH DATABASE ? AS turn_registry').run(this.turnRegistryPath);
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS turn_registry.pageweave_turn_roots(
          turn TEXT NOT NULL,
          workspace TEXT NOT NULL,
          PRIMARY KEY(turn, workspace)
        ) WITHOUT ROWID;
      `);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_changes(
        seq INTEGER PRIMARY KEY,
        root TEXT NOT NULL,
        turn TEXT NOT NULL,
        stamp REAL NOT NULL,
        command TEXT NOT NULL,
        operation TEXT NOT NULL,
        kind TEXT NOT NULL,
        item TEXT NOT NULL,
        prior TEXT,
        subsequent TEXT,
        undone INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS agent_turns ON agent_changes(root, turn, seq);
    `);
    if (this.turnRegistryPath) {
      this.db.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS agent_participants AFTER INSERT ON main.agent_changes
        BEGIN
          INSERT INTO turn_registry.pageweave_turn_roots(turn, workspace) VALUES(new.turn, new.root) ON CONFLICT DO NOTHING;
        END;
      `);
    }
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS agent_context(root, turn, stamp, command, operation);');
    this.db.exec('DELETE FROM temp.agent_context;');

    const alreadyUndone = this.db
      .prepare('SELECT 1 FROM agent_changes WHERE root = ? AND turn = ? AND undone = 1 LIMIT 1')
      .get(this.key, turnStr);
    if (alreadyUndone) throw new Error('该轮整理已撤销，请重新发起操作。');

    for (const [table, cols] of Object.entries(HISTORY_COLUMNS)) {
      for (const ev of ['INSERT', 'UPDATE', 'DELETE']) {
        const prior = ev === 'INSERT' ? 'NULL' : rowJsonExpr(cols, 'old.');
        const next = ev === 'DELETE' ? 'NULL' : rowJsonExpr(cols, 'new.');
        const item = ev === 'DELETE' ? 'old.id' : 'new.id';
        this.db.exec(`
          CREATE TEMP TRIGGER IF NOT EXISTS agent_${table}_${ev} AFTER ${ev} ON main.${table}
          WHEN EXISTS(SELECT 1 FROM agent_context) AND ${prior} IS NOT ${next}
          BEGIN
            INSERT INTO agent_changes(root, turn, stamp, command, operation, kind, item, prior, subsequent)
            SELECT root, turn, stamp, command, operation, '${table}', ${item}, ${prior}, ${next} FROM agent_context;
          END;
        `);
      }
    }
    this.db
      .prepare('INSERT INTO temp.agent_context VALUES (?,?,?,?,?)')
      .run(this.key, turnStr, Date.now() / 1000, upperUUID(), operation);
  }

  stopAgentTurn() {
    try {
      this.db.exec('DELETE FROM temp.agent_context;');
    } catch {}
  }

  runAgentSidebarMutation(turnId, operation, fn) {
    const recording = !['expand', 'collapse'].includes(operation);
    return this._tx(() => {
      if (recording) this.startAgentTurn(turnId, operation);
      try {
        const res = fn();
        if (recording) this.stopAgentTurn();
        if (res.changed) this._bump();
        return {
          ...res.payload,
          ...(res.changed ? { turnID: String(turnId).toUpperCase() } : {}),
          changed: Boolean(res.changed),
          version: this.versionToken(),
        };
      } catch (err) {
        if (recording) this.stopAgentTurn();
        throw err;
      }
    });
  }

  saveCategory({ id = null, parentId = null, name, icon = 'folder', colorHex = null }, useTx = true) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed || trimmed.length > 255 || /[\x00-\x1f]/.test(trimmed)) {
      throw new Error('请输入有效的分类名称。');
    }
    const cleanColor = colorHex === '' ? null : colorHex ?? null;
    if (cleanColor != null && !/^#[0-9a-fA-F]{6}$/.test(cleanColor)) {
      throw new Error('分类颜色请用 #RRGGBB。');
    }
    const cleanIcon = icon || 'folder';

    const work = () => {
      let categoryId = id ? String(id).toUpperCase() : upperUUID();
      let actualParent = parentId ? String(parentId).toUpperCase() : null;
      if (id) {
        const existing = this.db.prepare('SELECT id, parent FROM categories WHERE id = ?').get(categoryId);
        if (!existing) throw new Error('目标分类已不存在。');
        actualParent = existing.parent ?? null;
      } else {
        this._checkTarget(actualParent);
      }
      const nameKey = this._checkCategoryName(trimmed, actualParent, id ? categoryId : null);
      const t = appleNow();
      if (id) {
        this.db
          .prepare('UPDATE categories SET name = ?, name_key = ?, icon = ?, color = ?, updated = ? WHERE id = ?')
          .run(trimmed, nameKey, cleanIcon, cleanColor, t, categoryId);
      } else {
        const pos = this._nextPosition();
        this.db
          .prepare('INSERT INTO categories VALUES (?,?,?,?,?,?,?,?,?)')
          .run(categoryId, actualParent, trimmed, nameKey, cleanIcon, cleanColor, pos, t, t);
      }
      return categoryId;
    };

    const out = useTx ? this._tx(work) : work();
    if (useTx) this._bump();
    return out;
  }

  moveCategory(id, targetParentId, useTx = true) {
    const catId = String(id).toUpperCase();
    const target = targetParentId ? String(targetParentId).toUpperCase() : null;
    const work = () => {
      const cat = this.db.prepare('SELECT id, parent, name FROM categories WHERE id = ?').get(catId);
      if (!cat) throw new Error('分类已移除。');
      if ((cat.parent ?? null) === target) return false;
      this._checkTarget(target);
      if (target) {
        let cursor = target;
        const visited = new Set([catId]);
        while (cursor) {
          if (visited.has(cursor)) throw new Error('不能把分类移动到自己或其下级分类中。');
          visited.add(cursor);
          const row = this.db.prepare('SELECT parent FROM categories WHERE id = ?').get(cursor);
          cursor = row?.parent ?? null;
        }
      }
      this._checkCategoryName(cat.name, target, catId);
      const pos = this._nextPosition();
      this.db
        .prepare('UPDATE categories SET parent = ?, position = ?, updated = ? WHERE id = ?')
        .run(target, pos, appleNow(), catId);
      return true;
    };
    const changed = useTx ? this._tx(work) : work();
    if (useTx && changed) this._bump();
    return changed;
  }

  reorderCategory(id, beforeSiblingId = null, useTx = true) {
    const catId = String(id).toUpperCase();
    const beforeId = beforeSiblingId ? String(beforeSiblingId).toUpperCase() : null;
    const work = () => {
      const cat = this.db.prepare('SELECT id, parent FROM categories WHERE id = ?').get(catId);
      if (!cat) throw new Error('要排序的分类已移除。');
      if (catId === beforeId) return false;
      const siblings = this.db
        .prepare('SELECT id, position FROM categories WHERE parent IS ? ORDER BY position, id')
        .all(cat.parent ?? null);
      const fromIdx = siblings.findIndex((s) => s.id === catId);
      if (fromIdx < 0) throw new Error('要排序的分类不在这一层。');
      const [moved] = siblings.splice(fromIdx, 1);
      let toIdx = siblings.length;
      if (beforeId) {
        toIdx = siblings.findIndex((s) => s.id === beforeId);
        if (toIdx < 0) throw new Error('排序目标已移除或不在同一层级。');
      }
      if (toIdx === fromIdx) return false;
      siblings.splice(toIdx, 0, moved);
      let anyChanged = false;
      siblings.forEach((s, idx) => {
        if (Number(s.position) !== idx) {
          this.db.prepare('UPDATE categories SET position = ? WHERE id = ?').run(idx, s.id);
          anyChanged = true;
        }
      });
      return anyChanged;
    };
    const changed = useTx ? this._tx(work) : work();
    if (useTx && changed) this._bump();
    return changed;
  }

  moveItems(itemIds, targetCategoryId, useTx = true) {
    const ids = [...new Set(itemIds.map((x) => String(x).toUpperCase()))];
    if (!ids.length) return 0;
    const target = targetCategoryId ? String(targetCategoryId).toUpperCase() : null;
    const work = () => {
      this._checkTarget(target);
      let moved = 0;
      for (const itemId of ids) {
        const r1 = this.db.prepare('UPDATE files SET category = ? WHERE id = ?').run(target, itemId);
        const r2 = this.db.prepare('UPDATE shortcuts SET category = ? WHERE id = ?').run(target, itemId);
        if (r1.changes + r2.changes !== 1) {
          throw new Error('有选中的笔记入口已移除，请重新选择。');
        }
        moved += 1;
      }
      return moved;
    };
    const count = useTx ? this._tx(work) : work();
    if (useTx && count > 0) this._bump();
    return count;
  }

  branchRemoval(categoryIds = [], explicitItemIds = []) {
    const { categories, allItems } = this.rawData();
    const catById = new Map(categories.map((c) => [c.id, c]));
    const childrenMap = new Map();
    for (const c of categories) {
      const p = c.parentID || null;
      if (!childrenMap.has(p)) childrenMap.set(p, []);
      childrenMap.get(p).push(c.id);
    }
    const itemsByCat = new Map();
    for (const item of allItems) {
      if (!item.categoryID) continue;
      if (!itemsByCat.has(item.categoryID)) itemsByCat.set(item.categoryID, []);
      itemsByCat.get(item.categoryID).push(item);
    }

    const removedCats = new Set();
    const affectedItems = new Map();
    for (const id of explicitItemIds.map((x) => String(x).toUpperCase())) {
      const found = allItems.find((i) => i.id === id);
      if (found) affectedItems.set(found.id, { item: found, explicit: true });
    }
    const stack = categoryIds.map((x) => String(x).toUpperCase());
    while (stack.length) {
      const cid = stack.pop();
      if (!catById.has(cid) || removedCats.has(cid)) continue;
      removedCats.add(cid);
      for (const item of itemsByCat.get(cid) || []) {
        if (!affectedItems.has(item.id)) {
          affectedItems.set(item.id, { item, explicit: false });
        }
      }
      for (const childId of childrenMap.get(cid) || []) stack.push(childId);
    }
    return { removedCats, affectedItems };
  }

  removeSelection({ categoryIds = [], itemIds = [] }, useTx = true) {
    const { removedCats, affectedItems } = this.branchRemoval(categoryIds, itemIds);
    if (!removedCats.size && !affectedItems.size) return { removedCategories: 0, unassigned: 0, removedItems: 0 };

    const work = () => {
      let unassigned = 0;
      let removedItems = 0;
      for (const { item, explicit } of affectedItems.values()) {
        // Deleting a category NEVER deletes files or shortcuts; they return to uncategorized (null).
        // Explicit removal of a shortcut removes the shortcut entry; explicit removal in local store removes entry.
        const keepInRoot = item.isShortcut ? !explicit : Boolean(this.root);
        if (keepInRoot) {
          if (item.isShortcut) {
            this.db.prepare('UPDATE shortcuts SET category = NULL WHERE id = ?').run(item.id);
          } else {
            this.db.prepare('UPDATE files SET category = NULL WHERE id = ?').run(item.id);
          }
          unassigned += 1;
        } else {
          if (item.isShortcut) {
            this.db.prepare('DELETE FROM shortcuts WHERE id = ?').run(item.id);
          } else {
            this.db.prepare('DELETE FROM files WHERE id = ?').run(item.id);
          }
          removedItems += 1;
        }
      }
      // Delete categories bottom-up or directly under deferred FK
      for (const cid of removedCats) {
        this.db.prepare('UPDATE files SET category = NULL WHERE category = ?').run(cid);
        this.db.prepare('UPDATE shortcuts SET category = NULL WHERE category = ?').run(cid);
      }
      for (const cid of removedCats) {
        this.db.prepare('DELETE FROM categories WHERE id = ?').run(cid);
      }
      return { removedCategories: removedCats.size, unassigned, removedItems };
    };

    const res = useTx ? this._tx(work) : work();
    if (useTx) this._bump();
    return res;
  }

  addShortcut(filePath, categoryId = null, useTx = true) {
    const resolved = canonicalPath(filePath);
    const ext = path.extname(resolved).toLowerCase();
    if (!ORIGINAL_EXTENSIONS.has(ext) || !this._isRegularNonSymlink(resolved)) {
      throw new Error(`无法读取原文件「${path.basename(filePath)}」。请选择有效的 Markdown 或 HTML 文件。`);
    }
    // If file is already a top-level file in this workspace, return existing entry instead of duplicate shortcut
    if (this.root && path.dirname(resolved).toLowerCase() === this.root.toLowerCase()) {
      const rel = path.basename(resolved);
      const existingFile = this.db.prepare('SELECT id FROM files WHERE lower(path) = lower(?)').get(rel);
      if (existingFile) return { id: existingFile.id, isShortcut: false, added: false };
    }
    const target = categoryId ? String(categoryId).toUpperCase() : null;
    const work = () => {
      this._checkTarget(target);
      const existing = this.db
        .prepare(
          process.platform === 'win32'
            ? 'SELECT id FROM shortcuts WHERE lower(path) = lower(?)'
            : 'SELECT id FROM shortcuts WHERE path = ?',
        )
        .get(resolved);
      if (existing) return { id: existing.id, isShortcut: true, added: false };
      const id = upperUUID();
      this.db.prepare('INSERT INTO shortcuts VALUES (?,?,?)').run(id, resolved, target);
      return { id, isShortcut: true, added: true };
    };
    const res = useTx ? this._tx(work) : work();
    if (useTx && res.added) this._bump();
    return res;
  }

  createNote({ name, categoryId = null, markdown = '', html = false }) {
    if (!this.root) throw new Error('请先添加或打开工作目录。');
    const trimmed = String(name ?? '').trim();
    const lower = trimmed.toLowerCase();
    const ext =
      html || lower.endsWith('.html') || lower.endsWith('.htm')
        ? lower.endsWith('.htm')
          ? 'htm'
          : 'html'
        : lower.endsWith('.mdx')
          ? 'mdx'
          : lower.endsWith('.markdown')
            ? 'markdown'
            : 'md';
    const fileName = validNoteName(trimmed, ext);
    const fullPath = path.join(this.root, fileName);
    if (fs.existsSync(fullPath)) throw new Error(`「${fileName}」已存在。`);

    const content =
      ext === 'html' || ext === 'htm'
        ? markdown ||
          [
            '<!doctype html>',
            '<html lang="zh-CN">',
            '<head>',
            '  <meta charset="utf-8">',
            '  <meta name="viewport" content="width=device-width, initial-scale=1">',
            `  <title>${path.parse(fileName).name}</title>`,
            '</head>',
            '<body>',
            `  <h1>${path.parse(fileName).name}</h1>`,
            '</body>',
            '</html>',
            '',
          ].join('\n')
        : markdown;

    const target = categoryId ? String(categoryId).toUpperCase() : null;
    fs.writeFileSync(fullPath, content, { encoding: 'utf8', flag: 'wx' });
    try {
      const id = this._tx(() => {
        this._checkTarget(target);
        const itemId = upperUUID();
        this.db.prepare('INSERT INTO files VALUES (?,?,?)').run(itemId, fileName, target);
        return itemId;
      });
      this._bump();
      return { id, rel: fileName, filePath: fullPath, name: fileName };
    } catch (err) {
      try {
        fs.unlinkSync(fullPath);
      } catch {}
      throw err;
    }
  }

  renameFile(itemId, newName) {
    if (!this.root) throw new Error('请重新选择库内文件。');
    const id = String(itemId).toUpperCase();
    const row = this.db.prepare('SELECT id, path FROM files WHERE id = ?').get(id);
    if (!row) throw new Error('请重新选择库内文件。');
    const oldFull = path.join(this.root, ...row.path.split('/'));
    const ext = path.extname(oldFull).replace(/^\./, '');
    const valid = validNoteName(newName, ext);
    const newFull = path.join(path.dirname(oldFull), valid);
    if (newFull === oldFull) return { id, filePath: oldFull, rel: row.path, name: path.basename(oldFull) };
    if (
      fs.existsSync(newFull) &&
      newFull.normalize('NFC').toLowerCase() !== oldFull.normalize('NFC').toLowerCase()
    ) {
      throw new Error(`「${valid}」已存在。`);
    }
    const newRel = relativeInRoot(this.root, newFull);
    fs.renameSync(oldFull, newFull);
    try {
      this._tx(() => {
        this.db.prepare('UPDATE files SET path = ? WHERE id = ?').run(newRel, id);
      });
      this._bump();
      return { id, filePath: newFull, rel: newRel, name: valid };
    } catch (err) {
      try {
        fs.renameSync(newFull, oldFull);
      } catch {}
      throw err;
    }
  }

  relocateItem(itemId, newFilePath) {
    const id = String(itemId).toUpperCase();
    const resolved = canonicalPath(newFilePath);
    if (!this._isRegularNonSymlink(resolved)) throw new Error('请选择一个现有普通文件。');

    const shortcut = this.db.prepare('SELECT id FROM shortcuts WHERE id = ?').get(id);
    if (shortcut) {
      if (!ORIGINAL_EXTENSIONS.has(path.extname(resolved).toLowerCase())) {
        throw new Error('原文件入口仅支持 Markdown 或 HTML 文件。');
      }
      this._tx(() => {
        const dup = this.db
          .prepare('SELECT 1 FROM shortcuts WHERE lower(path) = lower(?) AND id <> ?')
          .get(resolved, id);
        if (dup) throw new Error('这个文件已在侧栏中。');
        this.db.prepare('UPDATE shortcuts SET path = ? WHERE id = ?').run(resolved, id);
      });
      this._bump();
      return { id, filePath: resolved, isShortcut: true };
    }

    const fileRow = this.db.prepare('SELECT id FROM files WHERE id = ?').get(id);
    if (!fileRow) throw new Error('该入口已移除。');
    const stored = this.root ? relativeInRoot(this.root, resolved) : resolved;
    this._tx(() => {
      const dup = this.db.prepare('SELECT 1 FROM files WHERE lower(path) = lower(?) AND id <> ?').get(stored, id);
      if (dup) throw new Error('这个文件已经登记。');
      this.db.prepare('UPDATE files SET path = ? WHERE id = ?').run(stored, id);
    });
    this._bump();
    return { id, filePath: resolved, isShortcut: false };
  }

  async trashFiles(itemIds, trashItemFn) {
    if (!this.root) throw new Error('请重新选择库内文件。');
    const ids = [...new Set(itemIds.map((x) => String(x).toUpperCase()))];
    const targets = ids.map((id) => {
      const row = this.db.prepare('SELECT id, path FROM files WHERE id = ?').get(id);
      if (!row) throw new Error('选中的文件入口已变化，请重新选择。');
      const full = path.join(this.root, ...row.path.split('/'));
      relativeInRoot(this.root, full);
      if (!this._isRegularNonSymlink(full)) {
        throw new Error(`「${path.basename(full)}」已移动或删除，请刷新工作目录。`);
      }
      return { id, full };
    });

    for (const t of targets) {
      await trashItemFn(t.full);
    }
    this._tx(() => {
      for (const t of targets) {
        this.db.prepare('DELETE FROM files WHERE id = ?').run(t.id);
      }
    });
    this._bump();
    return targets.map((t) => t.full);
  }

  importEntries(sourcePaths, categoryId = null, { forceCopy = false } = {}) {
    const targetCat = categoryId ? String(categoryId).toUpperCase() : null;
    const createdDisk = [];
    const copiesMap = new Map();
    const markdownPairs = [];
    let skipped = 0;

    const scanEntry = (inputPath) => {
      try {
        const lst = fs.lstatSync(inputPath, { throwIfNoEntry: false });
        if (!lst || lst.isSymbolicLink()) {
          skipped += 1;
          return null;
        }
        const real = canonicalPath(inputPath);
        if (this.root && !forceCopy && real.toLowerCase() === this.root.toLowerCase()) {
          skipped += 1;
          return null;
        }
        if (lst.isFile()) return { kind: 'file', path: real };
        if (lst.isDirectory()) {
          const children = fs
            .readdirSync(real, { withFileTypes: true })
            .filter((d) => !d.name.startsWith('.'))
            .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans', { numeric: true }))
            .map((d) => scanEntry(path.join(real, d.name)))
            .filter(Boolean);
          return { kind: 'folder', name: path.basename(real), children };
        }
      } catch {}
      skipped += 1;
      return null;
    };

    const scanned = sourcePaths.map(scanEntry).filter(Boolean);

    try {
      const materialize = (entry, destDir) => {
        if (!this.root) return entry;
        if (entry.kind === 'file') {
          let inside = false;
          if (!forceCopy) {
            try {
              relativeInRoot(this.root, entry.path);
              inside = true;
            } catch {
              inside = false;
            }
          }
          if (inside) return entry;
          if (copiesMap.has(entry.path)) return { kind: 'file', path: copiesMap.get(entry.path) };
          const destFile = uniquePath(destDir, path.basename(entry.path));
          fs.copyFileSync(entry.path, destFile, fs.constants.COPYFILE_EXCL);
          createdDisk.push(destFile);
          copiesMap.set(entry.path, destFile);
          if (MARKDOWN_EXTENSIONS.has(path.extname(entry.path).toLowerCase())) {
            markdownPairs.push([entry.path, destFile]);
          }
          return { kind: 'file', path: destFile };
        }
        const folderDest = uniquePath(destDir, entry.name);
        fs.mkdirSync(folderDest);
        createdDisk.push(folderDest);
        return {
          kind: 'folder',
          name: path.basename(folderDest),
          children: entry.children.map((c) => materialize(c, folderDest)),
        };
      };

      const materialized = scanned.map((e) => materialize(e, this.root));
      for (let i = 0; i < markdownPairs.length; i++) {
        const [src, dst] = markdownPairs[i];
        const linked = rewriteCopiedMarkdownAttachments(src, dst, this.root, copiesMap, createdDisk, true);
        for (const pair of linked) {
          markdownPairs.push(pair);
          materialized.push({ kind: 'file', path: pair[1] });
        }
      }

      const result = this._tx(() => {
        this._checkTarget(targetCat);
        let addedFiles = 0;
        let duplicates = 0;
        const createdCategories = [];
        let nextPos = this._nextPosition();

        const insertTree = (entry, parentCat) => {
          if (entry.kind === 'folder') {
            const nameKey = entry.name.normalize('NFC');
            const existing = this.db
              .prepare('SELECT id FROM categories WHERE parent IS ? AND name_key = ? ORDER BY position, id LIMIT 1')
              .get(parentCat, nameKey);
            let cid = existing?.id;
            if (!cid) {
              cid = upperUUID();
              const t = appleNow();
              this.db
                .prepare('INSERT INTO categories VALUES (?,?,?,?,?,?,?,?,?)')
                .run(cid, parentCat, entry.name, nameKey, 'folder', null, nextPos++, t, t);
              createdCategories.push(cid);
            }
            for (const child of entry.children) insertTree(child, cid);
            return;
          }
          const stored = this.root ? relativeInRoot(this.root, entry.path) : entry.path;
          const res = this.db
            .prepare('INSERT INTO files VALUES (?,?,?) ON CONFLICT(path) DO NOTHING')
            .run(upperUUID(), stored, parentCat);
          if (res.changes === 0) duplicates += 1;
          else addedFiles += 1;
        };

        for (const e of materialized) if (e.kind === 'folder') insertTree(e, targetCat);
        for (const e of materialized) if (e.kind === 'file') insertTree(e, targetCat);
        return {
          addedFiles,
          duplicates,
          skipped,
          createdCategories: createdCategories.length,
          files: createdDisk.filter((p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile()),
        };
      });

      this._bump();
      return result;
    } catch (err) {
      for (const p of createdDisk.reverse()) {
        fs.rmSync(p, { recursive: true, force: true });
      }
      throw err;
    }
  }

  importShortcutCopy(shortcutId) {
    if (!this.root) throw new Error('请先选择工作目录。');
    const id = String(shortcutId).toUpperCase();
    const row = this.db.prepare('SELECT id, path, category FROM shortcuts WHERE id = ?').get(id);
    if (!row) throw new Error('入口已不存在。');
    return this.importEntries([row.path], row.category || null, { forceCopy: true });
  }

  packageNotes(destinationPath) {
    const dest = path.resolve(destinationPath);
    if (fs.existsSync(dest)) {
      throw new Error(`「${path.basename(dest)}」已存在，请另选名称或位置。`);
    }
    const { categories, files } = this.rawData();
    if (!files.length && !categories.length) {
      throw new Error('笔记库中还没有可打包的内容。');
    }
    const staging = path.join(path.dirname(dest), `.mdai-package-${randomUUID()}`);
    fs.mkdirSync(staging, { recursive: false });

    const reserveMaker = () => {
      const used = new Set();
      const suffixes = new Map();
      return (original, isDir) => {
        const cleaned = String(original).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/, '');
        const baseName = !cleaned || cleaned === '.' || cleaned === '..' ? (isDir ? '未命名分类' : '未命名文件') : cleaned;
        const ext = isDir ? '' : path.extname(baseName);
        const stem = ext ? baseName.slice(0, -ext.length) : baseName;
        const cmpKey = baseName.toLowerCase();
        let num = suffixes.get(cmpKey) || 1;
        while (true) {
          const suffix = num === 1 ? '' : ` (${num})`;
          const candidate = `${stem || '_'}${suffix}${ext}`;
          num += 1;
          if (!used.has(candidate.toLowerCase())) {
            used.add(candidate.toLowerCase());
            suffixes.set(cmpKey, num);
            return candidate;
          }
        }
      };
    };

    try {
      const catsByParent = new Map();
      for (const c of categories) {
        const p = c.parentID || null;
        if (!catsByParent.has(p)) catsByParent.set(p, []);
        catsByParent.get(p).push(c);
      }
      const filesByCat = new Map();
      for (const f of files) {
        const p = f.categoryID || null;
        if (!filesByCat.has(p)) filesByCat.set(p, []);
        filesByCat.get(p).push(f);
      }

      const pending = [[null, staging]];
      const visited = new Set();
      let copiedFiles = 0;
      let createdCats = 0;
      let renamed = 0;

      while (pending.length) {
        const [parent, dir] = pending.pop();
        const reserve = reserveMaker();
        const childCats = (catsByParent.get(parent) || []).sort((a, b) =>
          a.sortOrder !== b.sortOrder ? a.sortOrder - b.sortOrder : a.id.localeCompare(b.id),
        );
        for (const c of childCats) {
          if (visited.has(c.id)) throw new Error('笔记库里存在循环分类层级，无法打包。');
          visited.add(c.id);
          const name = reserve(c.name, true);
          const childDir = path.join(dir, name);
          fs.mkdirSync(childDir);
          pending.push([c.id, childDir]);
          createdCats += 1;
          if (name !== c.name) renamed += 1;
        }
        const childFiles = (filesByCat.get(parent) || []).sort((a, b) => a.filePath.localeCompare(b.filePath));
        for (const f of childFiles) {
          if (!this._isRegularNonSymlink(f.filePath)) {
            throw new Error(`无法复制「${f.name}」：原路径没有可复制的普通文件。`);
          }
          const name = reserve(f.name, false);
          fs.copyFileSync(f.filePath, path.join(dir, name), fs.constants.COPYFILE_EXCL);
          copiedFiles += 1;
          if (name !== f.name) renamed += 1;
        }
      }
      if (createdCats !== categories.length || copiedFiles !== files.length) {
        throw new Error('笔记库里存在无法解析的分类层级，无法完整打包。');
      }
      fs.renameSync(staging, dest);
      return { files: copiedFiles, categories: createdCats, renamed, destination: dest };
    } catch (err) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }

  // Seamless WebDAV .mdai/catalog.json bridge
  exportToCatalog() {
    if (!this.root) return null;
    const { categories, files } = this.rawData();
    const catalogObj = {
      schemaVersion: 1,
      categories: categories.map((c) => ({
        id: c.id,
        name: c.name,
        ...(c.parentID ? { parentID: c.parentID } : {}),
        sortOrder: c.sortOrder,
        icon: c.icon || 'folder',
        ...(c.colorHex ? { colorHex: c.colorHex } : {}),
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      })),
      files: Object.fromEntries(
        files
          .filter((f) => f.categoryID)
          .map((f) => [
            f.rel,
            {
              id: f.id,
              categoryID: f.categoryID,
              updatedAt: new Date().toISOString(),
            },
          ]),
      ),
      deletedCategories: {},
    };
    const catFile = path.join(this.root, '.mdai', 'catalog.json');
    fs.mkdirSync(path.dirname(catFile), { recursive: true });
    fs.writeFileSync(catFile, JSON.stringify(catalogObj, null, 2), 'utf8');
    return catalogObj;
  }

  importFromCatalogIfPresent() {
    if (!this.root) return false;
    const catFile = path.join(this.root, '.mdai', 'catalog.json');
    if (!fs.existsSync(catFile)) return false;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(catFile, 'utf8'));
    } catch {
      return false;
    }
    if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.categories)) return false;

    this._tx(() => {
      const sorted = [...parsed.categories].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
      for (const c of sorted) {
        if (!c?.id || !c?.name) continue;
        const id = String(c.id).toUpperCase();
        const parent = c.parentID ? String(c.parentID).toUpperCase() : null;
        const t = c.updatedAt ? Date.parse(c.updatedAt) / 1000 - APPLE_EPOCH_OFFSET : appleNow();
        const exists = this.db.prepare('SELECT 1 FROM categories WHERE id = ?').get(id);
        if (exists) {
          this.db
            .prepare('UPDATE categories SET parent = ?, name = ?, name_key = ?, icon = ?, color = ?, position = ?, updated = ? WHERE id = ?')
            .run(parent, c.name, c.name.normalize('NFC'), c.icon || 'folder', c.colorHex || null, c.sortOrder ?? 0, t, id);
        } else {
          this.db
            .prepare('INSERT INTO categories VALUES (?,?,?,?,?,?,?,?,?)')
            .run(id, parent, c.name, c.name.normalize('NFC'), c.icon || 'folder', c.colorHex || null, c.sortOrder ?? 0, t, t);
        }
      }
      if (parsed.files && typeof parsed.files === 'object') {
        for (const [rel, meta] of Object.entries(parsed.files)) {
          if (!meta || typeof meta !== 'object') continue;
          const full = path.join(this.root, ...rel.split('/'));
          if (!this._isRegularNonSymlink(full)) continue;
          const cid = meta.categoryID ? String(meta.categoryID).toUpperCase() : null;
          if (cid && !this.db.prepare('SELECT 1 FROM categories WHERE id = ?').get(cid)) continue;
          const existing = this.db.prepare('SELECT id FROM files WHERE path = ?').get(rel);
          if (existing) {
            this.db.prepare('UPDATE files SET category = ? WHERE id = ?').run(cid, existing.id);
          } else {
            this.db
              .prepare('INSERT INTO files VALUES (?,?,?)')
              .run(String(meta.id || upperUUID()).toUpperCase(), rel, cid);
          }
        }
      }
    });
    this.refresh();
    this.revision += 1;
    return true;
  }
}

// Multi-workspace SidebarHistory (exact match with Mac SidebarHistory.swift)
function listSidebarHistory(stores, turnRegistryPath) {
  const all = new Map();
  for (const store of stores) {
    if (!store.root) continue;
    const hasTable = store.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_changes'")
      .get();
    if (!hasTable) continue;
    const rows = store.db
      .prepare(`
        SELECT turn, MAX(stamp) AS maxStamp, operation, COUNT(DISTINCT command) AS cnt, MIN(undone) AS minUndone
        FROM agent_changes WHERE root = ?
        GROUP BY turn, operation ORDER BY MAX(stamp) DESC
      `)
      .all(store.key);
    for (const r of rows) {
      const id = String(r.turn).toUpperCase();
      let entry = all.get(id);
      if (!entry) {
        entry = {
          id,
          stamp: Number(r.maxStamp),
          workspaces: [],
          operations: {},
          undone: true,
          missingWorkspaces: 0,
        };
        all.set(id, entry);
      }
      entry.stamp = Math.max(entry.stamp, Number(r.maxStamp));
      if (!entry.workspaces.includes(store.key)) entry.workspaces.push(store.key);
      entry.operations[r.operation] = (entry.operations[r.operation] || 0) + Number(r.cnt);
      entry.undone = entry.undone && Number(r.minUndone) === 1;
    }
  }

  if (all.size && turnRegistryPath && fs.existsSync(turnRegistryPath)) {
    const regDb = new DatabaseSync(turnRegistryPath);
    try {
      const hasReg = regDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pageweave_turn_roots'")
        .get();
      if (hasReg) {
        for (const r of regDb.prepare('SELECT turn, workspace FROM pageweave_turn_roots').all()) {
          const id = String(r.turn).toUpperCase();
          const entry = all.get(id);
          if (entry && !entry.workspaces.includes(r.workspace)) {
            entry.missingWorkspaces += 1;
          }
        }
      }
    } finally {
      regDb.close();
    }
  }

  return [...all.values()]
    .sort((a, b) => b.stamp - a.stamp)
    .map((t) => ({
      ...t,
      summary: {
        turnID: t.id,
        time: new Date(t.stamp * 1000).toISOString(),
        workspaces: t.workspaces,
        operations: t.operations,
        undone: t.undone,
        missingWorkspaces: t.missingWorkspaces,
        canUndo: !t.undone && t.missingWorkspaces === 0,
      },
    }));
}

function getSidebarTurnDetails(turn, stores, offset = 0) {
  const decodeItem = (jsonStr, kind) => {
    if (!jsonStr) return null;
    const vals = JSON.parse(jsonStr);
    const cols = HISTORY_COLUMNS[kind];
    if (!Array.isArray(vals) || !cols || vals.length !== cols.length) return null;
    if (kind === 'categories') {
      return {
        categoryID: vals[0],
        parentID: vals[1] || 'root',
        name: vals[2],
        icon: vals[4],
        colorHex: vals[5],
        position: vals[6],
      };
    }
    return {
      itemID: vals[0],
      name: path.basename(String(vals[1] || '')),
      categoryID: vals[2] || 'root',
    };
  };

  const entries = [];
  for (const store of stores) {
    if (!store.root || !turn.workspaces.includes(store.key)) continue;
    const rows = store.db
      .prepare('SELECT stamp, operation, kind, prior, subsequent FROM agent_changes WHERE root = ? AND turn = ? ORDER BY seq')
      .all(store.key, turn.id);
    for (const r of rows) {
      entries.push({
        stamp: Number(r.stamp),
        row: {
          workspace: store.key,
          operation: r.operation,
          kind: r.kind,
          before: decodeItem(r.prior, r.kind),
          after: decodeItem(r.subsequent, r.kind),
        },
      });
    }
  }
  entries.sort((a, b) => a.stamp - b.stamp);
  const allRows = entries.map((e) => e.row);
  const page = allRows.slice(offset, offset + 100);
  const res = {
    entries: page,
    totalEntries: allRows.length,
    turn: turn.summary,
  };
  if (offset + page.length < allRows.length) res.nextOffset = offset + page.length;
  return res;
}

function undoSidebarTurn(turnId, stores, turnRegistryPath) {
  const turns = listSidebarHistory(stores, turnRegistryPath);
  const wanted = turnId ? String(turnId).toUpperCase() : null;
  const selected = turns.find((t) => !t.undone && (!wanted || t.id === wanted));
  if (!selected) throw new Error('没有可撤销的 AI 分类整理记录。');
  if (selected.missingWorkspaces > 0) {
    throw new Error(`该轮还涉及 ${selected.missingWorkspaces} 个未连接的工作目录。请重新添加后再整轮撤销。`);
  }
  const targetStores = stores.filter((s) => s.root && selected.workspaces.includes(s.key));
  if (!targetStores.length || targetStores.length !== selected.workspaces.length) {
    throw new Error('工作目录列表已变化。');
  }

  const db = new DatabaseSync(targetStores[0].sqlitePath);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000; PRAGMA trusted_schema = OFF;');
    const schemas = ['main'];
    for (let i = 1; i < targetStores.length; i++) {
      const alias = `peer${i - 1}`;
      db.prepare(`ATTACH DATABASE ? AS ${alias}`).run(targetStores[i].sqlitePath);
      schemas.push(alias);
    }

    const conflictErr = () => new Error('相关分类或文件已被再次调整，无法安全撤销。已保留当前状态。');

    db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < schemas.length; i++) {
        const prefix = schemas[i];
        const store = targetStores[i];
        const records = db
          .prepare(
            `SELECT kind, item, prior, subsequent FROM ${prefix}.agent_changes WHERE root = ? AND turn = ? AND undone = 0 ORDER BY seq DESC`,
          )
          .all(store.key, selected.id);
        if (!records.length) throw conflictErr();

        for (const r of records) {
          const cols = HISTORY_COLUMNS[r.kind];
          if (!cols || !r.item) throw conflictErr();
          const table = `${prefix}.${r.kind}`;
          const curRow = db.prepare(`SELECT ${rowJsonExpr(cols)} AS j FROM ${table} WHERE id = ?`).get(r.item);
          const current = curRow ? curRow.j : null;
          if (current !== r.subsequent) throw conflictErr();

          if (r.prior == null) {
            if (r.kind === 'files') throw conflictErr();
            if (r.kind === 'categories') {
              for (const [t, fk] of [
                ['files', 'category'],
                ['shortcuts', 'category'],
                ['categories', 'parent'],
              ]) {
                const dep = db.prepare(`SELECT 1 FROM ${prefix}.${t} WHERE ${fk} = ? LIMIT 1`).get(r.item);
                if (dep) throw conflictErr();
              }
            }
            db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(r.item);
            continue;
          }

          const fields = JSON.parse(r.prior);
          if (!Array.isArray(fields) || fields.length !== cols.length || fields[0] !== r.item) {
            throw conflictErr();
          }
          const values = fields.map((v) => (v === null ? null : v));
          if (r.kind === 'categories') {
            const nameClash = db
              .prepare(`SELECT 1 FROM ${table} WHERE parent IS ? AND name_key = ? AND id <> ?`)
              .get(values[1], values[3], r.item);
            if (nameClash) throw conflictErr();
          }
          if (current == null) {
            if (r.kind === 'files') throw conflictErr();
            const placeholders = cols.map(() => '?').join(',');
            db.prepare(`INSERT INTO ${table}(${cols.join(',')}) VALUES(${placeholders})`).run(...values);
          } else {
            if (r.kind !== 'categories') {
              const pRow = db.prepare(`SELECT path FROM ${table} WHERE id = ?`).get(r.item);
              if (!pRow || pRow.path !== values[1]) throw conflictErr();
            }
            const assignments = cols
              .slice(1)
              .map((c) => `${c} = ?`)
              .join(',');
            db.prepare(`UPDATE ${table} SET ${assignments} WHERE id = ?`).run(...values.slice(1), r.item);
          }
        }

        const cycle = db
          .prepare(`
            WITH RECURSIVE reachable(id) AS (
              SELECT id FROM ${prefix}.categories WHERE parent IS NULL
              UNION ALL
              SELECT c.id FROM ${prefix}.categories c JOIN reachable r ON c.parent = r.id
            )
            SELECT 1 FROM ${prefix}.categories WHERE id NOT IN (SELECT id FROM reachable) LIMIT 1
          `)
          .get();
        if (cycle) throw conflictErr();

        db.prepare(`UPDATE ${prefix}.agent_changes SET undone = 1 WHERE root = ? AND turn = ?`).run(
          store.key,
          selected.id,
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  } finally {
    db.close();
  }

  for (const s of targetStores) s._bump();
  return {
    undone: true,
    turnID: selected.id,
    workspaces: selected.workspaces,
  };
}

module.exports = {
  ORIGINAL_EXTENSIONS,
  MARKDOWN_EXTENSIONS,
  NotesStore,
  wsKey,
  validNoteName,
  relativeInRoot,
  uniquePath,
  listSidebarHistory,
  getSidebarTurnDetails,
  undoSidebarTurn,
};
