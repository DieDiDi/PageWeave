const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash, randomUUID } = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const {
  relativeInRoot,
  listSidebarHistory,
  getSidebarTurnDetails,
  undoSidebarTurn,
} = require('./sqlite-store.cjs');

const MARKUP_EXTS = new Set(['md', 'mdx', 'markdown', 'html', 'htm']);
const SUPPORTED_LINK_EXTS = new Set(['md', 'mdx', 'markdown', 'html', 'htm', 'css']);
const READ_PAGE_BYTES = 96_000;

let docToolsContext = null;

function loadDocumentTools() {
  if (docToolsContext) return docToolsContext;
  const candidates = [
    path.resolve(__dirname, 'generated/document-tools.js'),
    path.resolve(__dirname, '../build/document-tools.js'),
  ];
  const scriptPath = candidates.find((p) => fs.existsSync(p));
  if (!scriptPath) throw new Error('缺少文档解析器 document-tools.js，请先运行构建。');
  const code = fs.readFileSync(scriptPath, 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { timeout: 5000 });
  if (!sandbox.DocumentTools?.inspect) throw new Error('无法初始化文档解析器。');
  docToolsContext = sandbox.DocumentTools;
  return docToolsContext;
}

function normalizeSource(text) {
  return String(text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function sourceRevision(normalizedText) {
  return createHash('sha256').update(normalizedText, 'utf8').digest('hex');
}

function fileVersionDigest(bytes, relPath, namespace = '') {
  const h = createHash('sha256');
  h.update(`${namespace}\0${relPath}\0`, 'utf8');
  h.update(bytes);
  return h.digest('hex');
}

function docIdForPath(filePath) {
  const norm = path.resolve(filePath);
  const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
  return 'doc-' + createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 24);
}

function validateRelativeWorkspacePath(rawPath, allowEmpty = false) {
  const p = rawPath === '.' || rawPath == null ? '' : String(rawPath);
  if (!allowEmpty && !p) throw new Error('请使用工作目录内的相对路径。');
  if (
    Buffer.byteLength(p, 'utf8') > 4096 ||
    p.includes('\0') ||
    p.includes('\\') ||
    (p &&
      p
        .split('/')
        .some((seg) => !seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.mdai'))
  ) {
    throw new Error('请使用工作目录内的相对路径，不能访问内部索引。');
  }
  return p;
}

function resolveWorkspacePath(rootDir, relPath, { isDirectory = false, makeParents = false, allowMissingLeaf = false } = {}) {
  const rootReal = fs.realpathSync(rootDir);
  if (path.resolve(rootDir).toLowerCase() !== rootReal.toLowerCase()) {
    throw new Error('工作目录已移动，请重新打开。');
  }
  if (!relPath) return rootReal;
  const parts = relPath.split('/');
  let cur = rootReal;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (/[<>:"/\\|?*\x00-\x1f]/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) {
      throw new Error('文件路径包含无效名称：' + relPath);
    }
    const isFolder = isDirectory || i + 1 < parts.length;
    cur = path.join(cur, part);
    const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!lst) {
      if (makeParents && isFolder) {
        fs.mkdirSync(cur);
      } else if (allowMissingLeaf) {
        if (i + 1 < parts.length) {
          for (let j = i + 1; j < parts.length; j++) {
            const rest = parts[j];
            if (/[<>:"/\\|?*\x00-\x1f]/.test(rest) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(rest)) {
              throw new Error('文件路径包含无效名称：' + relPath);
            }
            cur = path.join(cur, rest);
          }
        }
        break;
      } else {
        throw new Error('文件不存在：' + relPath);
      }
    } else if (lst.isSymbolicLink() || (isFolder ? !lst.isDirectory() : !lst.isFile())) {
      throw new Error('文件类型不符或路径含符号链接：' + relPath);
    }
  }
  relativeInRoot(rootReal, cur);
  return cur;
}

function paginate(rows, offset = 0, limit = 100) {
  const slice = rows.slice(offset, offset + limit);
  const res = { entries: slice, totalEntries: rows.length };
  if (offset + slice.length < rows.length) res.nextOffset = offset + slice.length;
  return res;
}

function isSurrogateBoundary(str, pos) {
  if (pos < 0 || pos > str.length) return false;
  if (pos === str.length) return true;
  const code = str.charCodeAt(pos);
  return !(code >= 0xdc00 && code <= 0xdfff);
}

function locateInSource(normalizedSource, args, currentRevision) {
  if (args.revision !== undefined && args.revision !== currentRevision) {
    throw new Error('文档已变化，请重新获取结构或正文。');
  }
  if (typeof args.text === 'string') {
    if (!args.text || args.from !== undefined || args.to !== undefined) {
      throw new Error('请使用非空原文或源码起止位置中的一种。');
    }
    const needle = normalizeSource(args.text);
    const occurrence = args.occurrence;
    if (!needle || (occurrence !== undefined && occurrence < 1)) {
      throw new Error('匹配序号从 1 开始。');
    }
    let start = 0;
    let count = 0;
    let selected = null;
    while (start < normalizedSource.length) {
      const idx = normalizedSource.indexOf(needle, start);
      if (idx < 0) break;
      count += 1;
      if (count > 1 && occurrence === undefined) {
        throw new Error('原文有多处匹配，请指定 occurrence 或使用文档结构中的位置。');
      }
      selected = [idx, idx + needle.length];
      if (occurrence === count) break;
      start = idx + 1;
      if (!isSurrogateBoundary(normalizedSource, start)) start += 1;
    }
    if (!selected || (occurrence !== undefined && occurrence !== count)) {
      throw new Error('未找到指定原文。');
    }
    return selected;
  }
  if (
    args.revision !== currentRevision ||
    args.occurrence !== undefined ||
    !Number.isInteger(args.from) ||
    !Number.isInteger(args.to) ||
    args.from >= args.to ||
    !isSurrogateBoundary(normalizedSource, args.from) ||
    !isSurrogateBoundary(normalizedSource, args.to)
  ) {
    throw new Error('请提供同一版本的 revision、from、to，范围不能截断字符或超出正文。');
  }
  return [args.from, args.to];
}

function pageUtf16Source(normalizedSource, offset = 0) {
  if (!isSurrogateBoundary(normalizedSource, offset)) {
    throw new Error('读取起点超出正文或截断字符。');
  }
  let end = offset + Math.min(60_000, normalizedSource.length - offset);
  if (!isSurrogateBoundary(normalizedSource, end)) end -= 1;
  const res = {
    content: normalizedSource.slice(offset, end),
    length: normalizedSource.length,
    revision: sourceRevision(normalizedSource),
  };
  if (end < normalizedSource.length) res.nextOffset = end;
  return res;
}

function inspectOutline(text, ext, args, offset = 0) {
  if (!MARKUP_EXTS.has(ext)) throw new Error('结构定位支持 Markdown 和 HTML。');
  const tools = loadDocumentTools();
  const parsed = JSON.parse(tools.inspect(text, ext, true, false));
  const tag = args.tag ? String(args.tag).toLowerCase() : null;
  const kind = args.kind ? String(args.kind) : null;
  const query = args.query ? String(args.query).toLowerCase() : null;
  const entries = (parsed.entries || []).filter((row) => {
    if (tag && row.tag !== tag) return false;
    if (kind && row.kind !== kind) return false;
    if (query) {
      return ['id', 'classes', 'label', 'tag'].some((k) =>
        String(row[k] || '').toLowerCase().includes(query),
      );
    }
    return true;
  });
  return {
    ...paginate(entries, offset, 100),
    revision: sourceRevision(text),
    length: text.length,
  };
}

function walkWorkspaceFiles(rootDir, { recursive = true, filterExts = null } = {}) {
  const rootReal = fs.realpathSync(rootDir);
  const results = [];
  const stack = [rootReal];
  while (stack.length) {
    const folder = stack.pop();
    if (fs.realpathSync(folder) !== folder) continue;
    for (const d of fs.readdirSync(folder, { withFileTypes: true })) {
      if (d.name.toLowerCase() === '.mdai' || d.isSymbolicLink()) continue;
      const full = path.join(folder, d.name);
      if (d.isDirectory()) {
        if (recursive) stack.push(full);
      } else if (d.isFile()) {
        const ext = path.extname(d.name).replace(/^\./, '').toLowerCase();
        if (filterExts && !filterExts.has(ext)) continue;
        try {
          results.push(relativeInRoot(rootReal, full));
        } catch {}
      }
    }
  }
  return results.sort();
}

class DocumentLinkAnalyzer {
  constructor() {
    this.anchors = new Map();
    this.tools = loadDocumentTools();
  }

  linksInFile(rootDir, relPath) {
    const full = resolveWorkspacePath(rootDir, relPath);
    const ext = path.extname(full).replace(/^\./, '').toLowerCase();
    if (!SUPPORTED_LINK_EXTS.has(ext)) return [];
    const bytes = fs.readFileSync(full);
    if (!isUtf8(bytes)) throw new Error('非 UTF-8 编码文件：' + relPath);
    const text = normalizeSource(bytes.toString('utf8'));
    const data = JSON.parse(this.tools.inspect(text, ext, false, true));
    this.anchors.set(relPath, new Set(data.anchors || []));
    const base = data.base || '';
    const parent = path.posix.dirname(relPath) === '.' ? '' : path.posix.dirname(relPath);

    const resolveRel = (val, fromDir) => {
      const clean = String(val).split(/[#?]/)[0];
      let decoded;
      try {
        decoded = decodeURIComponent(clean);
      } catch {
        return null;
      }
      if (
        !decoded ||
        decoded.startsWith('/') ||
        decoded.includes('\\') ||
        decoded.includes(':') ||
        /[\x00-\x1f]/.test(decoded)
      ) {
        return null;
      }
      const parts = fromDir ? fromDir.split('/').filter(Boolean) : [];
      for (const seg of decoded.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          if (!parts.length) return null;
          parts.pop();
        } else if (seg.toLowerCase() === '.mdai') {
          return null;
        } else {
          parts.push(seg);
        }
      }
      return parts.join('/');
    };

    let baseDir = parent;
    if (base) {
      const resolvedBase = resolveRel(base, parent);
      baseDir =
        resolvedBase == null
          ? null
          : base.endsWith('/') || base === '.'
            ? resolvedBase
            : path.posix.dirname(resolvedBase) === '.'
              ? ''
              : path.posix.dirname(resolvedBase);
    }

    const out = [];
    for (const ref of data.refs || []) {
      const input = String(ref.ref || '');
      const kind = String(ref.kind || 'link');
      const line = Number(ref.line || 1);
      const hashIdx = input.indexOf('#');
      let rawFrag = null;
      if (hashIdx >= 0) {
        try {
          rawFrag = decodeURIComponent(input.slice(hashIdx + 1));
        } catch {
          rawFrag = input.slice(hashIdx + 1);
        }
      }
      const emit = (targetPath, status) => ({
        source: relPath,
        path: targetPath,
        kind,
        line,
        status,
        fragment: status === 'ok' && rawFrag ? rawFrag : undefined,
      });

      if (/^(https?:)?\/\//i.test(input)) {
        let host = 'remote';
        try {
          host = new URL(input.startsWith('//') ? 'https:' + input : input).hostname || 'remote';
        } catch {}
        out.push(emit(host, 'external'));
        continue;
      }
      if (input.startsWith('#') && !base) {
        out.push(emit(relPath, 'ok'));
        continue;
      }
      if (baseDir === null) {
        out.push(emit('', 'out_of_scope'));
        continue;
      }
      let targetRel = resolveRel(input, baseDir);
      if (!targetRel) {
        out.push(emit('', 'out_of_scope'));
        continue;
      }
      if (kind === 'wiki' && !path.posix.extname(targetRel)) {
        try {
          resolveWorkspacePath(rootDir, targetRel + '.md');
          targetRel += '.md';
        } catch {}
      }
      try {
        resolveWorkspacePath(rootDir, targetRel);
        out.push(emit(targetRel, 'ok'));
        continue;
      } catch {}

      const candidate = path.join(rootDir, ...targetRel.split('/'));
      const lst = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (lst?.isSymbolicLink()) out.push(emit(targetRel, 'blocked'));
      else if (lst?.isDirectory()) out.push(emit(targetRel, 'directory'));
      else out.push(emit(targetRel, 'missing'));
    }
    return out;
  }
}

function analyzeWorkspaceLinks(rootDir, targetPath, backlinks, filter, offset) {
  const parser = new DocumentLinkAnalyzer();
  const all = !targetPath;
  const scan = all || backlinks || filter === 'shared';
  const links = [];
  const skipped = [];
  const referrers = new Map();
  const docs = scan ? walkWorkspaceFiles(rootDir, { filterExts: SUPPORTED_LINK_EXTS }) : [];
  const ordered = all ? docs : [targetPath, ...docs.filter((d) => d !== targetPath)];

  for (const doc of ordered) {
    try {
      const found = parser.linksInFile(rootDir, doc);
      for (const ref of found) {
        if (ref.status === 'ok' && ref.path !== ref.source) {
          if (!referrers.has(ref.path)) referrers.set(ref.path, new Set());
          referrers.get(ref.path).add(ref.source);
        }
        if (all || doc === targetPath || (backlinks && ref.status === 'ok' && ref.path === targetPath)) {
          links.push(ref);
        }
      }
    } catch (err) {
      if (doc === targetPath) throw err;
      skipped.push(doc);
    }
  }

  const rows = [];
  let incoming = 0;
  let missing = 0;
  let brokenAnchors = 0;

  for (const ref of links) {
    const row = {
      source: ref.source,
      path: ref.path,
      kind: ref.kind,
      line: ref.line,
      status: ref.status,
      ...(ref.fragment ? { fragment: ref.fragment } : {}),
    };
    const isBack = !all && ref.source !== targetPath;
    if (isBack) incoming += 1;
    row.direction = isBack ? 'incoming' : 'outgoing';
    const ext = path.posix.extname(ref.path).replace(/^\./, '').toLowerCase();
    const isAttachment = ref.kind === 'resource' || (ref.status === 'ok' && !MARKUP_EXTS.has(ext));
    const count = referrers.get(ref.path)?.size || 0;
    if (scan && ref.status === 'ok') {
      row.referringDocuments = count;
      row.shared = count > 1;
    }
    let broken = ref.status === 'missing';
    if (broken) missing += 1;
    if (ref.fragment && MARKUP_EXTS.has(ext)) {
      if (!scan && !parser.anchors.has(ref.path) && !skipped.includes(ref.path)) {
        try {
          parser.linksInFile(rootDir, ref.path);
        } catch {
          skipped.push(ref.path);
        }
      }
      const ids = parser.anchors.get(ref.path);
      if (ids && !ids.has(ref.fragment)) {
        row.status = 'missing_anchor';
        brokenAnchors += 1;
        broken = true;
      }
    }
    if (filter === 'broken' && !broken) continue;
    if (filter === 'attachments' && !isAttachment) continue;
    if (filter === 'shared' && (count < 2 || ref.status !== 'ok')) continue;
    rows.push(row);
  }

  return {
    ...paginate(rows, offset, 100),
    outgoing: links.length - incoming,
    incoming,
    missing,
    missingAnchors: brokenAnchors,
    documentsScanned: parser.anchors.size,
    skipped: skipped.length,
    skippedExamples: skipped.slice(0, 10),
    source: 'disk',
  };
}

function compareWorkspaces(stores, args, offset = 0) {
  const items = [];
  const errors = [];
  const recursive = args.recursive ?? true;

  for (let i = 0; i < stores.length; i++) {
    const store = stores[i];
    const explicit = i === 0 ? args.paths : args.otherPaths;
    const relPaths = explicit
      ? [...new Set(explicit.map((p) => validateRelativeWorkspacePath(p)))].sort()
      : walkWorkspaceFiles(store.root, { recursive });
    for (const rel of relPaths) {
      try {
        const full = resolveWorkspacePath(store.root, rel);
        const bytes = fs.readFileSync(full);
        const digest = createHash('sha256').update(bytes).digest('hex');
        items.push({
          workspace: store.key,
          path: rel,
          digest,
          size: bytes.length,
          name: path.posix.basename(rel).toLowerCase(),
        });
      } catch (err) {
        if (explicit) throw err;
        errors.push({ workspace: store.key, path: rel });
      }
    }
  }

  const byHash = new Map();
  const byName = new Map();
  for (const item of items) {
    if (!byHash.has(item.digest)) byHash.set(item.digest, []);
    byHash.get(item.digest).push(item);
    if (!byName.has(item.name)) byName.set(item.name, new Set());
    byName.get(item.name).add(item.digest);
  }
  const conflictNames = new Set(
    [...byName.entries()].filter(([, set]) => set.size > 1).map(([name]) => name),
  );
  const mode = args.filter || 'all';
  if (mode === 'duplicates') items.sort((a, b) => a.digest.localeCompare(b.digest));
  if (mode === 'conflicts') items.sort((a, b) => a.name.localeCompare(b.name));

  const rows = [];
  for (const item of items) {
    const eq = byHash.get(item.digest) || [];
    const conflict = conflictNames.has(item.name);
    if (mode === 'duplicates' && eq.length < 2) continue;
    if (mode === 'conflicts' && !conflict) continue;
    if (mode === 'unique' && eq.length !== 1) continue;
    rows.push({
      workspace: item.workspace,
      path: item.path,
      sha256: item.digest,
      bytes: item.size,
      sameContentCount: eq.length,
      sameNameDifferentContent: conflict,
    });
  }

  return {
    ...paginate(rows, offset, 100),
    scanned: items.length,
    duplicateGroups: [...byHash.values()].filter((g) => g.length > 1).length,
    conflictingNames: conflictNames.size,
    skipped: errors.length,
    skippedExamples: errors.slice(0, 10),
    source: 'disk',
  };
}

function batchCopyWorkspace(sourceStore, destStore, args) {
  const folder = args.destinationFolder ? validateRelativeWorkspacePath(args.destinationFolder) : '';
  const requested = (args.paths || []).map((p) => validateRelativeWorkspacePath(p));
  if (!requested.length || (sourceStore.root === destStore.root && !folder)) {
    throw new Error('请指定文件清单及不同的目标位置。');
  }
  const explicit = new Set(requested);
  const allPaths = new Set(requested);
  const skipped = new Set();

  if (args.includeAttachments) {
    const parser = new DocumentLinkAnalyzer();
    const pending = [...explicit];
    while (pending.length) {
      const cur = pending.pop();
      resolveWorkspacePath(sourceStore.root, cur);
      const ext = path.posix.extname(cur).replace(/^\./, '').toLowerCase();
      if (!SUPPORTED_LINK_EXTS.has(ext)) continue;
      for (const link of parser.linksInFile(sourceStore.root, cur)) {
        if (link.status === 'external' || allPaths.has(link.path)) continue;
        const lExt = path.posix.extname(link.path).replace(/^\./, '').toLowerCase();
        if (
          link.status !== 'ok' ||
          MARKUP_EXTS.has(lExt) ||
          link.path.split('/').some((s) => s.startsWith('.'))
        ) {
          skipped.add(`${cur} → ${link.path || link.status}`);
          continue;
        }
        allPaths.add(link.path);
        if (lExt === 'css') pending.push(link.path);
      }
    }
  }

  const newFiles = [];
  const reused = [];
  const conflicts = [];
  const stamps = new Map();
  let totalBytes = 0;

  for (const rel of [...allPaths].sort()) {
    const srcFull = resolveWorkspacePath(sourceStore.root, rel);
    const srcBytes = fs.readFileSync(srcFull);
    const srcHash = createHash('sha256').update(srcBytes).digest('hex');
    const outRel = folder ? `${folder}/${rel}` : rel;
    validateRelativeWorkspacePath(outRel);
    const dstFull = resolveWorkspacePath(destStore.root, outRel, { allowMissingLeaf: true });
    if (srcFull.toLowerCase() === dstFull.toLowerCase()) {
      throw new Error('来源与目标相同：' + rel);
    }
    stamps.set(rel, { srcFull, srcHash, dstFull, outRel });
    const dstStat = fs.lstatSync(dstFull, { throwIfNoEntry: false });
    if (dstStat) {
      if (dstStat.isFile() && !dstStat.isSymbolicLink()) {
        const dstHash = createHash('sha256').update(fs.readFileSync(dstFull)).digest('hex');
        if (dstHash === srcHash) reused.push(rel);
        else conflicts.push(rel);
      } else {
        conflicts.push(rel);
      }
    } else {
      newFiles.push(rel);
      totalBytes += srcBytes.length;
    }
  }

  const dryRun = Boolean(args.dryRun);
  const summary = () => ({
    sourceWorkspace: sourceStore.key,
    destinationWorkspace: destStore.key,
    destinationFolder: folder,
    dryRun,
    planned: newFiles.length,
    copied: dryRun ? 0 : newFiles.length,
    source: 'disk',
    requested: explicit.size,
    attachments: allPaths.size - explicit.size,
    bytes: totalBytes,
    reused: reused.length,
    conflicts: conflicts.length,
    skippedLinks: skipped.size,
    files: newFiles.slice(0, 100),
    conflictExamples: conflicts.slice(0, 30),
    reusedExamples: reused.slice(0, 30),
    skippedExamples: [...skipped].sort().slice(0, 30),
  });

  if (dryRun) return summary();
  if (conflicts.length) {
    throw new Error('同名文件内容不同，未复制任何文件：' + conflicts.slice(0, 10).join('、'));
  }

  const createdFiles = [];
  const createdDirs = [];
  try {
    for (const rel of newFiles) {
      const info = stamps.get(rel);
      const nowBytes = fs.readFileSync(info.srcFull);
      if (createHash('sha256').update(nowBytes).digest('hex') !== info.srcHash) {
        throw new Error('源文件已变化：' + rel);
      }
      // Make missing parent directories one by one so we can roll back cleanly
      const relParts = info.outRel.split('/').slice(0, -1);
      let dirCur = fs.realpathSync(destStore.root);
      for (const seg of relParts) {
        dirCur = path.join(dirCur, seg);
        if (!fs.existsSync(dirCur)) {
          fs.mkdirSync(dirCur);
          createdDirs.push(dirCur);
        }
      }
      fs.writeFileSync(info.dstFull, nowBytes, { flag: 'wx' });
      createdFiles.push([info.dstFull, info.srcHash]);
    }
    destStore.refresh();
    return summary();
  } catch (err) {
    for (const [f, h] of createdFiles.reverse()) {
      try {
        if (fs.existsSync(f) && createHash('sha256').update(fs.readFileSync(f)).digest('hex') === h) {
          fs.unlinkSync(f);
        }
      } catch {}
    }
    for (const d of createdDirs.reverse()) {
      try {
        fs.rmdirSync(d);
      } catch {}
    }
    throw err;
  }
}

function listCategoriesForMcp(stores, args, selectedCategoryInfo = null) {
  const nameFilter = args.name !== undefined ? String(args.name).trim() : null;
  const catIdFilter = args.categoryID !== undefined ? String(args.categoryID).toUpperCase() : null;
  const wsFilter = args.workspace !== undefined ? String(args.workspace) : null;
  const recursive = args.recursive ?? true;
  const includeFiles = args.includeFiles ?? true;
  const offset = Number(args.offset ?? 0);

  if ((nameFilter !== null && !nameFilter) || (nameFilter !== null && catIdFilter !== null)) {
    throw new Error('请按分类名称或有效的 categoryID 查询。');
  }
  const filteredStores = stores.filter((s) => s.root && (!wsFilter || s.key === wsFilter));
  if (!filteredStores.length) throw new Error('工作目录标识无效。');

  const rows = [];
  let total = 0;
  let matches = 0;
  const versions = {};

  const emit = (row) => {
    if (total >= offset && rows.length < 150) rows.push(row);
    total += 1;
  };

  for (const store of filteredStores) {
    const tree = store.sidebarTree();
    versions[tree.key] = tree.version;

    const catPath = (cid) => {
      const names = [];
      const seen = new Set();
      let cur = cid;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const c = tree.catById.get(cur);
        if (!c) break;
        names.push(c.name);
        cur = c.parentID;
      }
      return names.reverse();
    };

    const walk = (rootCats, rec) => {
      const out = [];
      const stack = [...rootCats].reverse();
      const seen = new Set();
      while (stack.length) {
        const c = stack.pop();
        if (!c || seen.has(c.id)) continue;
        seen.add(c.id);
        out.push(c);
        if (rec) {
          const kids = tree.categoryChildren.get(c.id) || [];
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        }
      }
      return out;
    };

    const emitFiles = (parentCatId) => {
      if (!includeFiles) return;
      const names = catPath(parentCatId);
      for (const item of tree.itemChildren.get(parentCatId) || []) {
        const row = {
          workspace: tree.key,
          categoryPath: names,
          itemID: item.id,
          type: item.isShortcut ? 'shortcut' : 'file',
          ...(parentCatId ? { categoryID: parentCatId } : {}),
        };
        if (item.isShortcut) row.name = item.name;
        else row.path = item.name;
        emit(row);
      }
    };

    const topCats = tree.categoryChildren.get(null) || [];
    let selectedCats = topCats;
    if (nameFilter !== null || catIdFilter !== null) {
      selectedCats = walk(topCats, true).filter((c) =>
        catIdFilter ? c.id === catIdFilter : c.name.toLowerCase() === nameFilter.toLowerCase(),
      );
    }
    matches += selectedCats.length;

    for (const c of walk(selectedCats, recursive)) {
      const direct = tree.itemChildren.get(c.id) || [];
      const shortcutsCount = direct.filter((i) => i.isShortcut).length;
      emit({
        type: 'category',
        workspace: tree.key,
        categoryID: c.id,
        categoryPath: catPath(c.id),
        version: tree.version,
        icon: c.icon || 'folder',
        colorHex: c.colorHex || '',
        directFiles: direct.length - shortcutsCount,
        directShortcuts: shortcutsCount,
        subcategories: (tree.categoryChildren.get(c.id) || []).length,
      });
      emitFiles(c.id);
    }
    if (nameFilter === null && catIdFilter === null) emitFiles(null);
  }

  const res = {
    entries: rows,
    matchedCategories: matches,
    totalEntries: total,
    versions,
  };
  if (total > offset + rows.length) res.nextOffset = offset + rows.length;
  if (
    selectedCategoryInfo &&
    (!wsFilter || wsFilter === selectedCategoryInfo.workspace)
  ) {
    res.selectedCategory = selectedCategoryInfo;
  }
  return res;
}

function annotateListEntriesWithCategories(response, stores) {
  if (!Array.isArray(response.entries) || !response.entries.length) return response;
  const storeMap = new Map(stores.filter((s) => s.root).map((s) => [s.key, s]));
  for (const row of response.entries) {
    if (row.type !== 'file' || !row.path || row.path.includes('/')) continue;
    const store = storeMap.get(row.workspace) || (stores.length === 1 ? stores[0] : null);
    if (!store) continue;
    const tree = store.sidebarTree();
    const found = tree.items.find((i) => !i.isShortcut && i.name === row.path);
    if (found) {
      const names = [];
      let cur = found.categoryID;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const c = tree.catById.get(cur);
        if (!c) break;
        names.push(c.name);
        cur = c.parentID;
      }
      row.categoryPath = names.reverse();
      if (found.categoryID) row.categoryID = found.categoryID;
    }
  }
  return response;
}

function listOrSearchSingleRoot(rootDir, action, args, skipOffset = null, limit = 150) {
  const relBase = validateRelativeWorkspacePath(args.path, true);
  const baseFull = resolveWorkspacePath(rootDir, relBase, { isDirectory: true });
  const query = String(args.query || '');
  if (action === 'workspace_search' && !query) throw new Error('请输入要查找的文字。');
  const recursive = action === 'workspace_search' || Boolean(args.recursive);
  const offset = skipOffset ?? Number(args.offset ?? 0);

  const pending = [baseFull];
  const entries = [];
  let matched = 0;
  let skippedLarge = 0;
  const rootReal = fs.realpathSync(rootDir);

  while (pending.length) {
    const folder = pending.pop();
    if (fs.realpathSync(folder) !== folder) continue;
    const items = fs
      .readdirSync(folder, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const d of items) {
      if (d.name.toLowerCase() === '.mdai' || d.isSymbolicLink()) continue;
      if (!d.isFile() && !d.isDirectory()) continue;
      const full = path.join(folder, d.name);
      let rel;
      try {
        rel = relativeInRoot(rootReal, full);
      } catch {
        continue;
      }
      const isDir = d.isDirectory();
      if (isDir && recursive) pending.push(full);
      const size = isDir ? 0 : fs.statSync(full).size;
      const row = { path: rel, type: isDir ? 'directory' : 'file', ...(!isDir ? { bytes: size } : {}) };

      if (action === 'workspace_search') {
        const hitName = d.name.toLowerCase().includes(query.toLowerCase());
        let hitBody = false;
        if (!isDir && size <= 8_388_608) {
          const bytes = fs.readFileSync(full);
          if (isUtf8(bytes)) {
            const text = bytes.toString('utf8');
            const idx = text.toLowerCase().indexOf(query.toLowerCase());
            if (idx >= 0) {
              hitBody = true;
              row.excerpt = text.slice(Math.max(0, idx - 80), idx + 200);
            }
          }
        } else if (!isDir && size > 8_388_608) {
          skippedLarge += 1;
        }
        if (!hitName && !hitBody) continue;
      }

      matched += 1;
      if (matched <= offset) continue;
      if (entries.length === limit) {
        return { entries, nextOffset: matched - 1, largeFilesNotSearched: skippedLarge, matched };
      }
      entries.push(row);
    }
  }
  return { entries, largeFilesNotSearched: skippedLarge, matched };
}

module.exports = {
  MARKUP_EXTS,
  READ_PAGE_BYTES,
  loadDocumentTools,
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
};
