const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NotesStore } = require('./sqlite-store.cjs');
const {
  DocumentPreviewLayout,
  hitTestDropDestination,
} = require('./layout-tree.cjs');
const {
  inspectOutline,
  analyzeWorkspaceLinks,
  compareWorkspaces,
  batchCopyWorkspace,
  listCategoriesForMcp,
  locateInSource,
  sourceRevision,
} = require('./mcp-host.cjs');

test('DocumentPreviewLayout presets, split, swap, grid order, and hitTestDropDestination', () => {
  const layout = new DocumentPreviewLayout();
  layout.place('C:\\notes\\a.md');
  assert.deepEqual(layout.files, ['C:\\notes\\a.md']);

  layout.arrange('wide', 'C:\\notes\\a.md', ['C:\\notes\\a.md', 'C:\\notes\\b.md', 'C:\\notes\\c.html']);
  assert.equal(layout.preset, 'wide');
  assert.equal(layout.slots.length, 3);
  assert.equal(layout.slots[2].file, 'C:\\notes\\a.md');

  const frames = layout.computeFrames(1200, 800, true, null);
  assert.equal(frames.board.cells.length, 3);
  assert.ok(frames.source && frames.source.width >= 280);

  // Swap two existing previews
  const targetSlot = frames.board.cells[0].id;
  const swapTarget = hitTestDropDestination(
    'C:\\notes\\a.md',
    { x: frames.board.cells[0].frame.x + 20, y: frames.board.cells[0].frame.y + 20 },
    frames.board.cells,
  );
  assert.equal(swapTarget.label, '交换位置');
  layout.place('C:\\notes\\a.md', { target: targetSlot });
  assert.equal(layout.slots[0].file, 'C:\\notes\\a.md');

  // Split edge hit test for new file
  const splitTarget = hitTestDropDestination(
    'C:\\notes\\d.md',
    { x: frames.board.cells[0].frame.x + 8, y: frames.board.cells[0].frame.y + 100 },
    frames.board.cells,
  );
  assert.equal(splitTarget.label, '分屏预览');
  assert.equal(splitTarget.edge, 'left');
});

test('MCP document_outline, locateInSource, workspace_links (missing_anchor), compare & batch copy', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-mcp-test-'));
  let store1, store2;
  try {
    const ws1 = path.join(tmp, 'ws1');
    const ws2 = path.join(tmp, 'ws2');
    fs.mkdirSync(path.join(ws1, 'assets'), { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });

    const md = '# Title\n\n## Intro\n\nSee [bad](#missing-sec) and ![pic](assets/logo.png) and [gone](nope.md).\n\n```js\nconst x = 1;\n```\n';
    const html = '<!doctype html><link rel="stylesheet" href="assets/site.css"><h1 id="top">Hello</h1><table><tr><td>Cell</td></tr></table>';
    fs.writeFileSync(path.join(ws1, 'guide.md'), md);
    fs.writeFileSync(path.join(ws1, 'page.html'), html);
    fs.writeFileSync(path.join(ws1, 'assets/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(ws1, 'assets/site.css'), 'body { background: url("logo.png"); }');

    fs.writeFileSync(path.join(ws2, 'dup-logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(ws2, 'guide.md'), '# Different Guide\n');

    store1 = new NotesStore({
      root: ws1,
      sqlitePath: path.join(ws1, '.mdai', 'library.sqlite'),
    });
    store2 = new NotesStore({
      root: ws2,
      sqlitePath: path.join(ws2, '.mdai', 'library.sqlite'),
    });

    // Outline
    const mdOutline = inspectOutline(md, 'md', {});
    assert.ok(mdOutline.entries.some((e) => e.kind === 'heading' && e.label === 'Intro' && e.sectionEnd > e.from));
    assert.ok(mdOutline.entries.some((e) => e.kind === 'code'));

    const htmlOutline = inspectOutline(html, 'html', { kind: 'table' });
    assert.equal(htmlOutline.entries.length, 1);

    // Locate literal & UTF-16 range
    const rev = sourceRevision(md);
    const [from, to] = locateInSource(md, { text: 'Intro' }, rev);
    assert.equal(md.slice(from, to), 'Intro');

    // Links & missing_anchor
    const broken = analyzeWorkspaceLinks(ws1, '', true, 'broken', 0);
    assert.ok(broken.entries.some((e) => e.status === 'missing_anchor' && e.fragment === 'missing-sec'));
    assert.ok(broken.entries.some((e) => e.status === 'missing' && e.path === 'nope.md'));

    const shared = analyzeWorkspaceLinks(ws1, '', true, 'shared', 0);
    assert.ok(shared.entries.some((e) => e.path === 'assets/logo.png' && e.shared === true));

    // Compare duplicates & conflicts across workspaces
    const dups = compareWorkspaces([store1, store2], { filter: 'duplicates' }, 0);
    assert.equal(dups.duplicateGroups, 1);
    const conflicts = compareWorkspaces([store1, store2], { filter: 'conflicts' }, 0);
    assert.equal(conflicts.conflictingNames, 1);

    // Batch copy with CSS & image attachments
    const dry = batchCopyWorkspace(store1, store2, {
      paths: ['page.html'],
      includeAttachments: true,
      dryRun: true,
    });
    assert.equal(dry.planned, 3); // page.html + assets/site.css + assets/logo.png
    assert.equal(dry.copied, 0);

    const copied = batchCopyWorkspace(store1, store2, {
      paths: ['page.html'],
      includeAttachments: true,
      dryRun: false,
    });
    assert.equal(copied.copied, 3);
    assert.ok(fs.existsSync(path.join(ws2, 'assets/logo.png')));

    // Categories listing
    const catId = store1.saveCategory({ name: 'Frontend', icon: 'globe', colorHex: '#1971C2' });
    const cats = listCategoriesForMcp([store1, store2], { workspace: store1.key });
    assert.equal(cats.matchedCategories, 1);
    assert.equal(cats.entries[0].categoryID, catId);

  } finally {
    store1?.close();
    store2?.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
});
