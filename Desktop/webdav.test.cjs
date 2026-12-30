const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { client, hash, listing, sync, local, atomic, catalog } = require('./webdav.cjs');
function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pw-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'local');
  fs.mkdirSync(root);
  const state = path.join(dir, 'cache.json'),
    store = new Map(),
    dirs = new Set(['', 'MdAI3']),
    log = [];
  const key = (rel) => 'MdAI3/' + rel;
  const etag = (bytes) => '"' + hash(bytes) + '"';
  async function request(u, opt) {
    const name = decodeURIComponent(u.pathname)
      .replace(/^\/pageweave\//, '')
      .replace(/\/$/, '');
    const { method, headers } = opt;
    assert.equal(u.origin, 'https://example.test');
    assert.equal(opt.redirect, 'error');
    assert.equal(headers.Authorization, 'Basic ' + Buffer.from('tester:test').toString('base64'));
    log.push(method);
    const old = store.get(name);
    if (method === 'PROPFIND') {
      if (!dirs.has(name)) return new Response(null, { status: 404 });
      const content = [...dirs, ...store.keys()]
        .filter(
          (k) =>
            k === name ||
            (k.startsWith(name ? name + '/' : '') &&
              !k.slice(name.length + Number(!!name)).includes('/')),
        )
        .map((k) => {
          const d = dirs.has(k);
          return (
            '<d:response><d:href>/pageweave/' +
            k.split('/').map(encodeURIComponent).join('/') +
            (d && k ? '/' : '') +
            '</d:href><d:propstat><d:prop><d:resourcetype>' +
            (d ? '<d:collection/>' : '') +
            '</d:resourcetype>' +
            (d ? '' : '<d:getetag>' + etag(store.get(k)) + '</d:getetag>') +
            '</d:prop></d:propstat></d:response>'
          );
        })
        .join('');
      return new Response('<d:multistatus xmlns:d="DAV:">' + content + '</d:multistatus>', {
        status: 207,
      });
    }
    if (method === 'MKCOL') {
      dirs.add(name);
      return new Response(null, { status: 201 });
    }
    if (old ? headers['If-Match'] !== etag(old) : headers['If-None-Match'] !== '*')
      return new Response(null, { status: 412 });
    if (method === 'GET') return new Response(old);
    assert.equal(method, 'PUT');
    store.set(name, opt.body);
    return new Response(null, { status: 201, headers: { etag: etag(opt.body) } });
  }
  const dav = client(
    { address: 'https://example.test/pageweave', folder: 'MdAI3', user: 'tester', password: 'test' },
    request,
  );
  return {
    root,
    state,
    log,
    dav,
    dirs,
    store,
    key,
    account: client({ address: 'https://example.test/pageweave', user: 'tester', password: 'test' }, request),
    run: (mode) => sync(root, dav, state, mode),
    put: (rel, data) => store.set(key(rel), Buffer.from(data)),
  };
}
test('preview, download Mac catalog, binary assets, no-op and incremental upload', async (t) => {
  const { root, dirs, put, run, store, key, log, dav } = fixture(t);
  assert.deepEqual(await dav.test(), ['MdAI3']);
  dirs.add(key('.mdai'));
  dirs.add(key('文档 #1'));
  put(catalog, JSON.stringify({ schemaVersion: 1, categories: [], files: {} }));
  put('文档 #1/图%.png', [0, 1, 255]);
  put('说明.md', '初始');
  fs.writeFileSync(path.join(root, 'local.html'), 'preview');
  assert.equal((await run()).length, 4);
  assert.deepEqual(fs.readdirSync(root), ['local.html']);
  await run('pull');
  assert.ok(!log.includes('PUT'));
  assert.deepEqual([...fs.readFileSync(local(root, '文档 #1/图%.png'))], [0, 1, 255]);
  await run('both');
  assert.equal(store.get(key('local.html')).toString(), 'preview');
  log.length = 0;
  assert.deepEqual(await run('both'), []);
  assert.ok(log.every((x) => x === 'PROPFIND'));
  fs.writeFileSync(local(root, '说明.md'), '更新');
  await run('both');
  assert.equal(store.get(key('说明.md')).toString(), '更新');
  put('说明.md', '手机');
  await run('both');
  assert.equal(fs.readFileSync(local(root, '说明.md'), 'utf8'), '手机');
});
test('two edits, conflict copy and unilateral deletion', async (t) => {
  const { root, put, run, store, key } = fixture(t);
  put('a.md', 'initial');
  await run('both');
  fs.writeFileSync(local(root, 'a.md'), 'local');
  put('a.md', 'remote');
  assert.deepEqual(await run('both'), [['冲突', 'a.md']]);
  assert.equal(fs.readFileSync(local(root, 'a.md'), 'utf8'), 'local');
  assert.equal(
    fs.readFileSync(local(root, '.mdai/conflicts/' + hash('remote') + '/a.md'), 'utf8'),
    'remote',
  );
  store.delete(key('a.md'));
  assert.deepEqual(await run('both'), [['单侧删除', 'a.md']]);
  assert.equal(store.size, 0);
});
test('remote edit after listing fails closed', async (t) => {
  const { dav, run, root, put } = fixture(t);
  put('a.md', 'hello');
  await run('both');
  fs.writeFileSync(local(root, 'a.md'), 'local');
  const scan = dav.scan;
  dav.scan = async () => {
    const items = await scan();
    put('a.md', 'late');
    return items;
  };
  await assert.rejects(run('both'), /412/);
});
test('reject traversal, alternate streams, collisions, HTTP and cross-origin DAV', async (t) => {
  const { root, run, put } = fixture(t);
  for (const rel of ['../escape', 'x:y', 'CON.md', '/abs', 'a\\b', 'x.'])
    assert.throws(() => local(root, rel));
  assert.throws(() => client({ address: 'http://example.test', user: 'a', password: 'b' }));
  assert.throws(() =>
    listing(
      '<multistatus xmlns="DAV:"><response><href>https://bad.example/x</href></response></multistatus>',
      new URL('https://ok.example/'),
    ),
  );
  put('hi.md', '1');
  put('Hi.md', '2');
  await assert.rejects(run('both'), /冲突/);
  const file = local(root, 'hello.md');
  atomic(file, 'first', null);
  assert.throws(() => atomic(file, 'new', hash('earlier')));
  assert.equal(fs.readFileSync(file, 'utf8'), 'first');
});
test('excluded metadata never uploads and invalid catalog is refused', async (t) => {
  const { root, run, dirs, put, key } = fixture(t);
  fs.writeFileSync(local(root, '.mdai/library.sqlite', true), 'local db');
  fs.writeFileSync(local(root, '.secret.md'), 'hidden');
  assert.deepEqual(await run('both'), []);
  dirs.add(key('.mdai'));
  put(catalog, '{}');
  await assert.rejects(run('pull'), /分类/);
});
test('new files created after preview require a new plan', async (t) => {
  const { root, dav, state, store } = fixture(t),
    plan = new Map();
  await sync(root, dav, state, 'preview', undefined, plan);
  fs.writeFileSync(local(root, 'late.md'), 'new');
  await assert.rejects(sync(root, dav, state, 'both', undefined, plan), /重新预览/);
  assert.equal(store.size, 0);
});
test('batch copy includes referenced images, reuses assets and never overwrites conflicting destinations', (t) => {
  const { root } = fixture(t),
    dest = fixture(t).root;
  const { copyFiles, inspect } = require('./workspace-tools.cjs');
  fs.writeFileSync(local(root, 'a.md'), '![image](images/pic.png)');
  fs.writeFileSync(local(root, 'images/pic.png', true), Buffer.from([0, 2, 3]));
  const opts = { paths: ['a.md'], includeAttachments: true };
  assert.equal(copyFiles(root, dest, { ...opts, dryRun: true }).length, 2);
  assert.deepEqual(fs.readdirSync(dest), []);
  copyFiles(root, dest, opts);
  assert.equal(
    copyFiles(root, dest, opts).every((x) => x.status === 'reuse'),
    true,
  );
  assert.equal(
    inspect(
      [
        ['1', root],
        ['2', dest],
      ],
      'workspace_compare',
      { filter: 'duplicates' },
    ).total,
    2,
  );
  fs.writeFileSync(local(dest, 'a.md'), 'other');
  assert.throws(() => copyFiles(root, dest, opts), /同名/);
  assert.equal(fs.readFileSync(local(dest, 'a.md'), 'utf8'), 'other');
});

const { syncFolders, accountId } = require('./webdav-folders.cjs');
function accountFixture(t) {
  const f = fixture(t);
  const plans = new Map();
  const options = { parent: f.root, dav: f.account, profile: path.dirname(f.root) };
  return {
    ...f,
    syncAccount: (mode, manual = false) => syncFolders({ ...options, mode, plans: manual ? plans : null }),
  };
}

test('account discovers new local and remote folders, root notes and empty directories without sidebar entries', async (t) => {
  const { root, dirs, store, account, syncAccount, log } = accountFixture(t);
  assert.equal(account.id, accountId('https://example.test/pageweave/', 'tester'));
  dirs.delete('MdAI3');
  fs.mkdirSync(path.join(root, '听课笔记', '空目录'), { recursive: true });
  fs.writeFileSync(local(root, '听课笔记/cme295.md'), 'lecture');
  fs.writeFileSync(local(root, '听课笔记/.mdai/library.sqlite', true), 'private');
  fs.writeFileSync(local(root, '根目录.md'), 'root');
  const preview = await syncAccount('preview', true);
  assert.ok(
    preview.some(
      (r) =>
        r.name === '听课笔记' && r.actions.some(([a, rel]) => a === '上传' && rel === '听课笔记/cme295.md'),
    ),
  );
  assert.ok(log.every((method) => method === 'PROPFIND'));
  await syncAccount('both', true);
  assert.ok(dirs.has('听课笔记/空目录'));
  assert.equal(store.get('听课笔记/cme295.md').toString(), 'lecture');
  assert.equal(store.get('根目录.md').toString(), 'root');
  assert.equal(store.size, 2);
  dirs.add('手机');
  dirs.add('手机/空目录');
  store.set('手机/记录.md', Buffer.from('from phone'));
  fs.writeFileSync(local(root, '本地新增/子目录/新建.md', true), 'from PC');
  await syncAccount('both');
  assert.ok(dirs.has('本地新增/子目录'));
  assert.ok(fs.statSync(path.join(root, '手机', '空目录')).isDirectory());
  assert.equal(fs.readFileSync(local(root, '手机/记录.md'), 'utf8'), 'from phone');
  log.length = 0;
  assert.deepEqual(
    (await syncAccount('both')).flatMap((r) => r.actions),
    [],
  );
  assert.ok(log.every((method) => method === 'PROPFIND'));
});

test('pull never creates remote directories and a changed preview stops before writing', async (t) => {
  const { root, log, syncAccount, dirs, put } = accountFixture(t);
  fs.writeFileSync(local(root, '本地/文档.md', true), 'draft');
  put('test.md', 'remote');
  await syncAccount('preview', true);
  fs.mkdirSync(path.join(root, 'late'));
  await assert.rejects(syncAccount('both', true), /重新预览/);
  assert.deepEqual(fs.readdirSync(root).sort(), ['late', '本地']);
  await syncAccount('preview', true);
  await syncAccount('pull', true);
  assert.ok(!log.includes('MKCOL') && !log.includes('PUT'));
  assert.equal(fs.readFileSync(local(root, 'MdAI3/test.md'), 'utf8'), 'remote');
  await syncAccount('both');
  assert.ok(dirs.has('late'));
});

test('account remembers deleted folders, preserves conflicts and ignores internal metadata', async (t) => {
  const { root, store, dirs, syncAccount, put } = accountFixture(t);
  put('a.md', 'base');
  await syncAccount('both');
  fs.writeFileSync(local(root, 'MdAI3/a.md'), 'PC');
  put('a.md', 'phone');
  await syncAccount('both');
  assert.equal(
    fs.readFileSync(local(root, 'MdAI3/.mdai/conflicts/' + hash('phone') + '/a.md'), 'utf8'),
    'phone',
  );
  assert.equal(store.size, 1);
  dirs.delete('MdAI3');
  store.clear();
  const rows = await syncAccount('both');
  assert.deepEqual(rows[0].actions, [['单侧删除', 'MdAI3/']]);
  assert.ok(!dirs.has('MdAI3'));
  assert.equal(fs.readFileSync(local(root, 'MdAI3/a.md'), 'utf8'), 'PC');
});

test('account imports existing directory history before inferring uploads', async (t) => {
  const { root, dav, state, store, syncAccount } = accountFixture(t);
  const notebook = path.join(root, 'MdAI3');
  fs.mkdirSync(notebook);
  fs.writeFileSync(local(notebook, 'old.md'), 'saved');
  const legacy = path.join(path.dirname(state), hash(notebook).slice(0, 24) + '-' + dav.id + '.json');
  fs.writeFileSync(legacy, JSON.stringify({ 'old.md': { hash: hash('saved') } }));
  const rows = await syncAccount('both');
  assert.deepEqual(rows[0].actions, [['单侧删除', 'MdAI3/old.md']]);
  assert.equal(store.size, 0);
});

test('account shares per-notebook catalogs but excludes its database, conflict copies and hidden directories', async (t) => {
  const { root, store, syncAccount } = accountFixture(t);
  const body = JSON.stringify({ schemaVersion: 1, categories: [], files: {} });
  fs.writeFileSync(local(root, '课程/' + catalog, true), body);
  fs.writeFileSync(local(root, '课程/.mdai/conflicts/a/副本.md', true), 'private');
  fs.writeFileSync(local(root, '.git/info.json', true), '{}');
  fs.writeFileSync(local(root, 'node_modules/dependency/package.json', true), '{}');
  await syncAccount('both');
  assert.deepEqual([...store.keys()], ['课程/' + catalog]);
  assert.equal(store.get('课程/' + catalog).toString(), body);
});

test('account checks file edits across the entire tree before writing an earlier directory', async (t) => {
  const { root, log, syncAccount, put } = accountFixture(t);
  fs.mkdirSync(path.join(root, 'empty'));
  put('later.md', 'before');
  await syncAccount('preview', true);
  put('later.md', 'after');
  await assert.rejects(syncAccount('both', true), /重新预览/);
  assert.ok(!log.includes('MKCOL'));
  assert.equal(fs.existsSync(path.join(root, 'MdAI3')), false);
});
