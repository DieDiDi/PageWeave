const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  NotesStore,
  listSidebarHistory,
  getSidebarTurnDetails,
  undoSidebarTurn,
} = require('./sqlite-store.cjs');

test('SQLite workspace index, shortcuts, multi-workspace AI turn undo, packager & catalog bridge', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-sqlite-test-'));
  try {
    const wsA = path.join(tmp, 'wsA');
    const wsB = path.join(tmp, 'wsB');
    const extDir = path.join(tmp, 'external');
    const regPath = path.join(tmp, 'sidebar-turns.sqlite');
    fs.mkdirSync(wsA);
    fs.mkdirSync(wsB);
    fs.mkdirSync(extDir);

    fs.writeFileSync(path.join(wsA, 'alpha.md'), '# Alpha\n');
    fs.writeFileSync(path.join(wsB, 'beta.html'), '<h1>Beta</h1>\n');
    const extNote = path.join(extDir, 'outside.md');
    fs.writeFileSync(extNote, '# Outside\n');

    const storeA = new NotesStore({
      root: wsA,
      sqlitePath: path.join(wsA, '.mdai', 'library.sqlite'),
      turnRegistryPath: regPath,
    });
    const storeB = new NotesStore({
      root: wsB,
      sqlitePath: path.join(wsB, '.mdai', 'library.sqlite'),
      turnRegistryPath: regPath,
    });

    assert.equal(storeA.sidebarTree().items.length, 1);
    assert.equal(storeA.sidebarTree().items[0].name, 'alpha.md');

    // Add shortcut and import shortcut copy
    const sc = storeA.addShortcut(extNote, null);
    assert.equal(sc.isShortcut, true);
    assert.equal(storeA.sidebarTree().items.length, 2);
    const imp = storeA.importShortcutCopy(sc.id);
    assert.equal(imp.addedFiles, 1);
    assert.equal(storeA.sidebarTree().items.length, 3);

    // Multi-workspace AI turn mutation & atomic undo
    const turn1 = randomUUID().toUpperCase();
    let createdCatA;
    storeA.runAgentSidebarMutation(turn1, 'create', () => {
      createdCatA = storeA.saveCategory(
        { name: 'Projects', icon: 'briefcase.fill', colorHex: '#1971C2' },
        false,
      );
      return { changed: true, payload: { categoryID: createdCatA } };
    });
    const alphaItem = storeA.sidebarTree().items.find((i) => i.name === 'alpha.md');
    storeA.runAgentSidebarMutation(turn1, 'assign', () => {
      storeA.moveItems([alphaItem.id], createdCatA, false);
      return { changed: true, payload: {} };
    });
    let createdCatB;
    storeB.runAgentSidebarMutation(turn1, 'create', () => {
      createdCatB = storeB.saveCategory(
        { name: 'Projects', icon: 'briefcase.fill', colorHex: '#2F9E44' },
        false,
      );
      return { changed: true, payload: { categoryID: createdCatB } };
    });

    assert.equal(storeA.sidebarTree().categories.length, 1);
    assert.equal(storeB.sidebarTree().categories.length, 1);

    const history = listSidebarHistory([storeA, storeB], regPath);
    assert.equal(history.length, 1);
    assert.equal(history[0].workspaces.length, 2);
    assert.equal(history[0].summary.canUndo, true);

    const details = getSidebarTurnDetails(history[0], [storeA, storeB]);
    assert.equal(details.totalEntries, 3);

    // Missing workspace blocks partial undo
    assert.throws(() => undoSidebarTurn(turn1, [storeA], regPath), /未连接的工作目录/);

    // Connected workspaces undo atomically
    const undone = undoSidebarTurn(turn1, [storeA, storeB], regPath);
    assert.equal(undone.undone, true);
    assert.equal(storeA.sidebarTree().categories.length, 0);
    assert.equal(storeB.sidebarTree().categories.length, 0);
    assert.equal(
      storeA.sidebarTree().items.find((i) => i.name === 'alpha.md').categoryID,
      null,
    );

    // Catalog bridge & Packager
    const catId = storeA.saveCategory({ name: 'Docs', icon: 'doc.text', colorHex: '#E8590C' });
    storeA.moveItems([alphaItem.id], catId);
    storeA.exportToCatalog();
    assert.ok(fs.existsSync(path.join(wsA, '.mdai', 'catalog.json')));

    const pkgDest = path.join(tmp, 'Packaged Notes');
    const pkgRes = storeA.packageNotes(pkgDest);
    assert.equal(pkgRes.categories, 1);
    assert.equal(pkgRes.files, 2); // alpha.md + outside.md copy (shortcut excluded!)
    assert.ok(fs.existsSync(path.join(pkgDest, 'Docs', 'alpha.md')));

    storeA.close();
    storeB.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
