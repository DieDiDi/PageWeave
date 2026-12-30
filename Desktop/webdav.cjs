const fs = require('node:fs'),
  path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { SaxesParser } = require('saxes');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const catalog = '.mdai/catalog.json';
const limit = 128 * 1024 * 1024;
const exists = (p) => fs.lstatSync(p, { throwIfNoEntry: false });
function check(name) {
  if (
    !name ||
    name.length > 230 ||
    /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)
  )
    throw Error('Windows 无法使用这个名称：' + name);
  return name;
}
function local(root, rel, mkdir = false) {
  let file = root;
  if (!exists(root)?.isDirectory() || fs.realpathSync(root) !== root) throw Error('目录不可用或已更改');
  const parts = rel.split('/');
  for (const [i, name] of parts.entries()) {
    file = path.join(file, check(name));
    const st = exists(file);
    if (st?.isSymbolicLink() || (st && (i === parts.length - 1 ? !st.isFile() : !st.isDirectory())))
      throw Error('不安全的文件路径：' + rel);
    if (!st && mkdir && i < parts.length - 1) fs.mkdirSync(file);
  }
  return file;
}
function atomic(file, data, expected) {
  const tmp = path.join(path.dirname(file), '.pw-' + randomUUID());
  fs.writeFileSync(tmp, data, { flag: 'wx' });
  try {
    if (expected === null) fs.linkSync(tmp, file);
    else {
      if (expected && (!exists(file)?.isFile() || hash(fs.readFileSync(file)) !== expected))
        throw Error('文件已被其他程序修改：' + path.basename(file));
      fs.renameSync(tmp, file);
    }
  } finally {
    if (exists(tmp)) fs.unlinkSync(tmp);
  }
}
function permitted(rel, dir, account = false) {
  // A first-level notebook can share its catalog, never its database or backups.
  if (account && /^[^./][^/]*\/\.mdai(?:\/catalog\.json)?$/.test(rel) && permitted(rel.split('/')[0], true)) {
    return dir ? rel.endsWith('/.mdai') : rel.endsWith('/' + catalog);
  }
  if (rel === catalog || (dir && rel === '.mdai')) return true;
  if (
    rel
      .split('/')
      .some((s) => s.startsWith('.') || /^(node_modules|\$recycle.bin|desktop.ini|thumbs.db)$/i.test(s))
  )
    return false;
  return (
    dir ||
    /\.(md|markdown|mdx|html?|txt|pdf|png|jpe?g|webp|gif|avif|svg|bmp|tiff?|heic|mp[34]|m4a|mov|wav|webm|ogg|flac|zip|csv|tsv|json|css|docx?|xlsx?|pptx?|bib|tex|woff2?)$/i.test(
      rel,
    )
  );
}
function listing(xml, base) {
  const parser = new SaxesParser({ xmlns: true }),
    rows = [];
  let row, field, value;
  parser.on('doctype', () => {
    throw Error('无效的 WebDAV 响应');
  });
  parser.on('opentag', (node) => {
    if (node.uri !== 'DAV:') return;
    if (node.local === 'response') row = {};
    if (row && node.local === 'collection') row.dir = true;
    if (row && ['href', 'getetag', 'getcontentlength'].includes(node.local)) {
      field = node.local;
      value = '';
    }
  });
  parser.on('text', (text) => {
    if (field) value += text;
  });
  parser.on('closetag', (node) => {
    if (node.local === field && row) {
      row[field] = value.trim();
      field = null;
    }
    if (node.local === 'response' && row) {
      const url = new URL(row.href, base);
      if (url.origin !== base.origin || url.search || url.hash) throw Error('WebDAV 返回了其他地址');
      const parent = decodeURIComponent(base.pathname).replace(/\/$/, '');
      const parts = url.pathname.replace(/\/$/, '').split('/');
      const name = decodeURIComponent(parts.pop());
      if (decodeURIComponent(url.pathname).replace(/\/$/, '') !== parent) {
        if (decodeURIComponent(parts.join('/')) !== parent) throw Error('WebDAV 返回了目录外的文件');
        rows.push({
          name: check(name),
          dir: !!row.dir,
          etag: row.getetag,
          size: Number(row.getcontentlength),
        });
      }
      row = null;
    }
  });
  parser.write(xml).close();
  if (!/multistatus/i.test(xml)) throw Error('服务器未返回 WebDAV 文件列表');
  return rows;
}
async function bytes(res, max = limit) {
  if (Number(res.headers.get('content-length')) > max) throw Error('文件超过大小限制');
  let total = 0,
    chunks = [];
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > max) throw Error('文件超过大小限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function client({ address, user, password, folder }, request = fetch) {
  const url = new URL(address);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !user ||
    !password ||
    user.includes(':')
  )
    throw Error('请填写 HTTPS 地址、用户名和密码');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/';
  const prefix = folder ? folder.split('/').map(check) : [];
  const target = (parts, dir = false) =>
    new URL(parts.map(encodeURIComponent).join('/') + (parts.length && dir ? '/' : ''), url);
  async function call(method, u, headers = {}, body, allow = []) {
    const res = await request(u, {
      method,
      headers: {
        Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64'),
        'Accept-Encoding': 'identity',
        ...headers,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
    });
    if (!allow.includes(res.status)) {
      await res.body?.cancel();
      throw Error(
        method +
          ' ' +
          decodeURIComponent(u.pathname) +
          ' · HTTP ' +
          res.status +
          ({ 401: '，请检查账号密码', 403: '，没有权限', 412: '，远端已变化，请重新预览' }[res.status] || ''),
      );
    }
    return res;
  }
  const dirs = new Set(['']);
  async function list(parts, missing = false) {
    const u = target(parts, true);
    const res = await call(
      'PROPFIND',
      u,
      { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
      '<propfind xmlns="DAV:"><prop><resourcetype/><getetag/><getcontentlength/></prop></propfind>',
      missing ? [207, 404] : [207],
    );
    if (res.status === 404) {
      await res.body?.cancel();
      return [];
    }
    dirs.add(parts.join('/'));
    return listing((await bytes(res, 12 * 1024 * 1024)).toString(), u);
  }
  async function ensureDirectory(parts) {
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i);
      if (dirs.has(dir.join('/'))) continue;
      const res = await call('MKCOL', target(dir, true), {}, undefined, [201, 405]);
      await res.body?.cancel();
      if (res.status === 405) await list(dir);
      dirs.add(dir.join('/'));
    }
  }
  return {
    id: hash(JSON.stringify([url.href, user, prefix])),
    child(name) {
      return client({ address, user, password, folder: check(name) }, request);
    },
    async test() {
      return (await list([])).filter((r) => r.dir && !r.name.startsWith('.')).map((r) => r.name);
    },
    async scan(requireFolder = false, account = false) {
      const map = new Map();
      map.directories = [];
      async function visit(parts) {
        if (parts.length > 40 || map.size > 50000) throw Error('目录层级或文件数量超限');
        for (const r of await list(
          prefix.concat(parts),
          !requireFolder && !parts.length && prefix.length > 0,
        )) {
          const rel = [...parts, r.name].join('/');
          if (!permitted(rel, r.dir, account)) continue;
          if (r.dir) {
            map.directories.push(rel);
            await visit([...parts, r.name]);
          } else map.set(rel, r);
        }
      }
      await visit([]);
      return map;
    },
    async get(rel, r) {
      if (r.size > limit) throw Error('文件超过 128 MB：' + rel);
      const res = await call(
        'GET',
        target(prefix.concat(rel.split('/'))),
        r.etag && !r.etag.startsWith('W/') ? { 'If-Match': r.etag } : {},
        undefined,
        [200],
      );
      return bytes(res);
    },
    mkdir(rel) {
      return ensureDirectory(prefix.concat(rel.split('/').map(check)));
    },
    async put(rel, data, r) {
      const parts = prefix.concat(rel.split('/'));
      await ensureDirectory(parts.slice(0, -1));
      if (r && !/^"[^"]+"$/.test(r.etag || '')) throw Error('服务器未提供强 ETag，已停止覆盖：' + rel);
      const res = await call(
        'PUT',
        target(parts),
        r ? { 'If-Match': r.etag } : { 'If-None-Match': '*' },
        data,
        [201, 200, 204],
      );
      await res.body?.cancel();
      return res.headers.get('etag');
    },
  };
}
function files(root, all = false, account = false) {
  const map = new Map();
  map.directories = [];
  function visit(dir, prefix) {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + d.name;
      if (d.isSymbolicLink() || !permitted(rel, d.isDirectory(), account)) continue;
      if (d.isDirectory()) {
        map.directories.push(rel);
        visit(path.join(dir, d.name), rel + '/');
      } else if (d.isFile() && (all || /\.(md|markdown|mdx|html?)$/i.test(rel)))
        map.set(rel, path.join(dir, d.name));
    }
  }
  visit(root, '');
  return map;
}
async function sync(
  root,
  dav,
  stateFile,
  mode = 'preview',
  progress = () => {},
  plan = null,
  account = null,
) {
  if (!exists(root)?.isDirectory() || fs.realpathSync(root) !== root) throw Error('目录不可用或已更改');
  const remote = await dav.scan(false, Boolean(account));
  const disk = files(root, true, Boolean(account));
  const prior = exists(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : {};
  const before = new Map(Object.entries(prior));
  const localDirs = new Set(disk.directories);
  const remoteDirs = new Set(remote.directories);
  const folders = new Set([...localDirs, ...remoteDirs]);
  if (account) account.initialize(before, folders);
  let names = [...new Set([...remote.keys(), ...disk.keys(), ...before.keys()])]
    .filter((rel) => !rel.endsWith('/'))
    .sort((a, b) => Number(a.endsWith(catalog)) - Number(b.endsWith(catalog)));
  const aliases = new Map();
  for (const rel of names) {
    local(root, rel);
    const k = rel.normalize('NFC').toLowerCase();
    if (aliases.has(k)) throw Error('Windows 文件名冲突：' + rel + ' / ' + aliases.get(k));
    aliases.set(k, rel);
  }
  const actions = [];
  if (account) {
    const blocked = new Set();
    for (const dir of folders) {
      local(root, dir + '/.placeholder');
      const key = dir.normalize('NFC').toLowerCase();
      if (aliases.has(key)) throw Error('文件与目录重名：' + dir);
      aliases.set(key, dir);
    }
    if (plan) {
      // Validate the entire tree before creating any collections or transferring files.
      const snapshot = hash(
        JSON.stringify(
          [...folders, ...names].sort().map((rel) => {
            const file = disk.get(rel);
            const st = file && fs.statSync(file);
            return [rel, localDirs.has(rel), remoteDirs.has(rel), st?.size, st?.mtimeMs, remote.get(rel)];
          }),
        ),
      );
      if (mode === 'preview') plan.set('/', snapshot);
      else if (plan.get('/') !== snapshot) throw Error('本地或远端内容已变化，请重新预览');
    }
    for (const dir of [...folders].sort()) {
      if (dir === '.mdai' || dir.endsWith('/.mdai')) continue;
      const key = dir + '/';
      if (blocked.has(path.posix.dirname(dir))) {
        blocked.add(dir);
        continue;
      }
      if (localDirs.has(dir) !== remoteDirs.has(dir)) {
        if (before.has(key)) {
          blocked.add(dir);
          actions.push(['单侧删除', key]);
          continue;
        }
        const upload = localDirs.has(dir);
        const skip = upload && mode === 'pull';
        actions.push([skip ? '跳过上传目录' : upload ? '上传目录' : '下载目录', key]);
        if (mode === 'preview' || skip) continue;
        if (upload) await dav.mkdir(dir);
        else local(root, key + '.placeholder', true);
      }
      if (mode !== 'preview') before.set(key, { dir: true });
    }
    for (const key of before.keys()) {
      if (key.endsWith('/') && !folders.has(key.slice(0, -1))) before.delete(key);
    }
    if (blocked.size)
      names = names.filter((rel) => !blocked.has(path.posix.dirname(rel).replace(/\/\.mdai$/, '')));
  }
  function backupPath(kind, version, rel) {
    const split = account ? rel.indexOf('/') + 1 : 0;
    return rel.slice(0, split) + '.mdai/' + kind + '/' + version + '/' + rel.slice(split);
  }
  for (const [i, rel] of names.entries()) {
    progress(i + 1, names.length, rel);
    const r = remote.get(rel),
      old = before.get(rel),
      file = local(root, rel);
    if (!r && !disk.has(rel)) {
      before.delete(rel);
      continue;
    }
    if (r?.size > limit || (disk.has(rel) && fs.statSync(file).size > limit)) {
      actions.push(['超出限制', rel]);
      continue;
    }
    if (!disk.has(rel) && r && mode === 'preview') {
      plan?.set(rel, old ? '单侧删除' : '下载');
      actions.push([old ? '单侧删除' : '下载', rel]);
      continue;
    }
    const data = disk.has(rel) ? fs.readFileSync(file) : null,
      left = data ? hash(data) : null;
    let received;
    const cached = old && r?.etag && old.etag === r.etag && !r.etag.startsWith('W/');
    const right = r ? (cached ? old.hash : hash((received = await dav.get(rel, r)))) : null;
    if (left === right) {
      before.set(rel, { hash: left, etag: r.etag });
      continue;
    }
    let action =
      old && (!left || !right)
        ? '单侧删除'
        : !left || left === old?.hash
          ? '下载'
          : !right || right === old?.hash
            ? '上传'
            : '冲突';
    actions.push([mode === 'pull' && action === '上传' ? '跳过上传' : action, rel]);
    if (mode === 'preview') plan?.set(rel, action);
    else if (plan && plan.get(rel) !== action) throw Error('同步内容已变化，请重新预览：' + rel);
    if (mode === 'preview' || action === '单侧删除') continue;
    if (action === '上传') {
      if (mode === 'pull') continue;
      const etag = await dav.put(rel, data, r);
      before.set(rel, { hash: left, etag });
    } else {
      received ??= await dav.get(rel, r);
      if (hash(received) !== right) throw Error('远端发生变化，请重试');
      if (action === '冲突') {
        const backup = local(root, backupPath('conflicts', right, rel), true);
        if (!exists(backup)) atomic(backup, received, null);
        continue;
      }
      if (rel === catalog || rel.endsWith('/' + catalog)) validateCatalog(JSON.parse(received));
      if (left) atomic(local(root, backupPath('versions', left, rel), true), data);
      atomic(local(root, rel, true), received, left);
      before.set(rel, { hash: right, etag: r.etag });
    }
    if (i % 64 === 0) atomic(stateFile, JSON.stringify(Object.fromEntries(before)));
  }
  if (mode !== 'preview') atomic(stateFile, JSON.stringify(Object.fromEntries(before)));
  return actions;
}
function validateCatalog(c) {
  if (
    c.schemaVersion !== 1 ||
    !Array.isArray(c.categories) ||
    !c.files ||
    typeof c.files !== 'object' ||
    Array.isArray(c.files)
  )
    throw Error('不支持的分类索引');
  const ids = new Set(c.categories.map((x) => x.id));
  if (
    ids.size !== c.categories.length ||
    c.categories.some((x) => typeof x.name !== 'string' || typeof x.id !== 'string') ||
    Object.values(c.files).some((x) => !x || typeof x !== 'object')
  )
    throw Error('分类数据无效');
  return c;
}
module.exports = { hash, check, local, atomic, client, files, sync, catalog, validateCatalog, listing };
