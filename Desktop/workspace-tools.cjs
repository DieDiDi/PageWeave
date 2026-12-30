const fs = require('node:fs'),
  path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { hash, files, local, atomic } = require('./webdav.cjs');
const { rewriteMarkdownAttachments } = require('../Sources/NotesManagerFeature/markdown-attachments.js');
const doc = /\.(md|mdx|markdown|html?)$/i;
function references(rel, bytes) {
  const targets = new Set();
  if (!/\.(md|markdown|mdx|html?|css)$/i.test(rel) || bytes.length > 8e6) return targets;
  const content = bytes.toString();
  function add(raw) {
    if (!raw || /^[\\/]|:|^#/.test(raw)) return;
    const key = path.posix.join(path.posix.dirname(rel), raw.split(/[?#]/)[0]);
    if (key.split('/').some((k) => k.startsWith('.'))) return;
    targets.add(key);
  }
  rewriteMarkdownAttachments(content, add);
  for (const m of content.matchAll(/(?:src=|href=|url\()\s*['"]?([^'")\n]+)/gi)) {
    try {
      add(decodeURIComponent(m[1]));
    } catch {}
  }
  return targets;
}
function copyFiles(source, dest, params) {
  const entries = files(source, true),
    folder = params.destinationFolder;
  if (folder?.split('/').some((p) => p.startsWith('.'))) throw Error('不支持隐藏目录');
  const queue = new Set(params.paths),
    plan = [];
  for (const rel of queue) {
    if (!entries.has(rel) || rel.startsWith('.')) throw Error('文件不可用：' + rel);
    const file = local(source, rel);
    if (fs.statSync(file).size > 128 * 1024 * 1024) throw Error('文件过大');
    const bytes = fs.readFileSync(file);
    if (params.includeAttachments)
      for (const ref of references(rel, bytes)) if (entries.has(ref) && !doc.test(ref)) queue.add(ref);
    const target = folder ? folder + '/' + rel : rel,
      to = local(dest, target);
    plan.push({
      path: rel,
      target,
      version: hash(bytes),
      status: !fs.existsSync(to)
        ? 'copy'
        : hash(fs.readFileSync(to)) === hash(bytes)
          ? 'reuse'
          : 'conflict',
    });
  }
  if (!params.dryRun) {
    if (plan.some((x) => x.status === 'conflict')) throw Error('目标存在同名不同内容的文件，未复制');
    const created = [];
    try {
      for (const item of plan.filter((x) => x.status === 'copy')) {
        const bytes = fs.readFileSync(local(source, item.path));
        if (hash(bytes) !== item.version) throw Error('来源已变化');
        const file = local(dest, item.target, true);
        atomic(file, bytes, null);
        created.push([file, item.version]);
      }
    } catch (e) {
      for (const [file, v] of created)
        if (fs.existsSync(file) && hash(fs.readFileSync(file)) === v) fs.unlinkSync(file);
      throw e;
    }
  }
  return plan;
}
function inspect(roots, name, a) {
  const results = [],
    index = new Map(),
    byName = new Map();
  for (const [workspace, root] of roots) {
    const entries = files(root, true);
    for (const [rel, file] of entries) {
      if (rel.startsWith('.')) continue;
      if (name !== 'workspace_links' && a.path && rel !== a.path && !rel.startsWith(a.path + '/'))
        continue;
      const size = fs.statSync(file).size,
        row = { workspace, path: rel, size };
      if (name === 'workspace_list') {
        results.push(row);
        continue;
      }
      if (size > 128 * 1024 * 1024) continue;
      if (name === 'workspace_compare') {
        if (
          (a.paths && a.workspace === workspace && !a.paths.includes(rel)) ||
          (a.otherPaths && a.otherWorkspace === workspace && !a.otherPaths.includes(rel))
        )
          continue;
        const digest = hash(fs.readFileSync(file)),
          basename = path.basename(file).toLowerCase();
        if (!index.has(digest)) index.set(digest, []);
        if (!byName.has(basename)) byName.set(basename, new Set());
        byName.get(basename).add(digest);
        index.get(digest).push(row);
      } else if (name === 'workspace_search') {
        const q = a.query.toLowerCase(),
          bytes = size < 8e6 ? fs.readFileSync(file) : null;
        const text = bytes && isUtf8(bytes) ? bytes.toString() : '',
          at = text.toLowerCase().indexOf(q);
        if (at >= 0 || rel.toLowerCase().includes(q))
          results.push({ ...row, excerpt: text.slice(Math.max(0, at - 70), at + 120) });
      } else if (
        name === 'workspace_links' &&
        size < 8e6 &&
        /\.(css|html?|md|markdown|mdx)$/i.test(rel)
      ) {
        for (const target of references(rel, fs.readFileSync(file))) {
          if (
            a.path &&
            rel !== a.path &&
            ((!a.backlinks && a.backlinks !== undefined) || a.path !== target)
          )
            continue;
          const missing = !entries.has(target);
          if ((a.filter === 'broken' && !missing) || (a.filter === 'attachments' && doc.test(target)))
            continue;
          results.push({ ...row, target, missing });
        }
      }
    }
  }
  for (const [sha256, group] of index) {
    const conflict = group.some((x) => byName.get(path.basename(x.path).toLowerCase()).size > 1);
    if (
      (a.filter === 'duplicates' && group.length < 2) ||
      (a.filter === 'unique' && group.length !== 1) ||
      (a.filter === 'conflicts' && !conflict)
    )
      continue;
    results.push({ sha256, files: group, conflict });
  }
  const offset = a.offset || 0;
  return {
    entries: results.slice(offset, offset + 80),
    total: results.length,
    nextOffset: offset + 80 < results.length ? offset + 80 : undefined,
  };
}
function readFile(root, a) {
  if (a.path.split('/').some((k) => k.startsWith('.'))) throw Error('不能读取内部索引或隐藏文件');
  const file = local(root, a.path),
    size = fs.statSync(file).size;
  if (size > 128 * 1024 * 1024) throw Error('文件超过 128 MB');
  const b = fs.readFileSync(file),
    version = hash(b);
  if (a.metadataOnly) return { size, version };
  const offset = a.offset || 0,
    encoding = a.encoding || 'utf8';
  let end = Math.min(b.length, offset + 96000);
  if (encoding === 'utf8') {
    if (!isUtf8(b)) throw Error('请使用 base64');
    while (end < b.length && (b[end] & 192) === 128) end--;
  }
  return {
    size,
    version,
    encoding,
    content: b.toString(encoding, offset, end),
    nextOffset: end < b.length ? end : undefined,
  };
}
module.exports = { inspect, copyFiles, readFile };
