const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

module.exports = async (win, ctx, profile) => {
  let code = 1;
  try {
    const { uiActions, workspace, stores, openedPlugins } = ctx;
    const js = (s) => win.webContents.executeJavaScript(s);
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const wait = async (expr, timeoutLoops = 100, contents = win.webContents) => {
      for (let i = 0; i < timeoutLoops; i++) {
        if (await contents.executeJavaScript(expr)) return;
        await pause(100);
      }
      throw new Error('Timed out waiting for: ' + expr);
    };

    // 1. Verify Mac-aligned Empty State
    await wait('!!document.querySelector("#emptyState") && !document.querySelector("#emptyState").hidden');
    await pause(300);
    fs.writeFileSync(
      path.join(profile, 'home.png'),
      (await win.webContents.capturePage()).resize({ width: 1200 }).toPNG(),
    );

    // 2. Seed Markdown + HTML documents in the active SQLite workspace
    const store = [...stores.values()][0];
    assert.ok(store?.root, 'Active SQLite workspace should be ready');

    const mdNote = store.createNote({
      name: '设计笔记.md',
      markdown:
        '# 城市漫步\n\n在午后的街道上，记录光线与建筑。\n\n## 计划\n\n- 老城街区\n- 植物园\n\n```js\nconst time = 15;\n```\n',
    });
    const refMd = store.createNote({
      name: '参考资料.md',
      markdown: '# 参考资料\n\n> 第二份 Markdown 预览卡片，支持公式 $E=mc^2$。\n',
    });

    // Copy example HTML file into workspace to test HTMLEditor + pageweave://assets/
    const exampleHtml = path.resolve(__dirname, '../Examples/海岸手记.html');
    const htmlDest = path.join(store.root, '海岸手记.html');
    if (fs.existsSync(exampleHtml)) {
      fs.copyFileSync(exampleHtml, htmlDest);
    } else {
      fs.writeFileSync(
        htmlDest,
        '<!doctype html><html><body><h1>海岸手记</h1><p>风从东边来，带着海盐气息。</p></body></html>',
      );
    }
    store.refresh();

    // Create an Open Color + SF Symbol category
    const catId = store.saveCategory({
      name: '工程文档',
      icon: 'briefcase.fill',
      colorHex: '#1971C2',
    });
    const mdItem = store.sidebarTree().items.find((i) => i.name === '设计笔记.md');
    store.moveItems([mdItem.id], catId);
    uiActions.refreshWorkspaces();

    await wait('document.querySelectorAll(".tree-row").length >= 4');

    // 3. Open Markdown (YankNote) and HTML (HTMLEditor) tabs & arrange Two-Column Split + Edit Mode
    await uiActions.openDoc({ file: mdNote.filePath });
    const readDisk = (file) =>
      fs
        .readFileSync(file, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n');
    const testTyping = async (file, holder, selector, split) => {
      if (split) await uiActions.setEditMode({ enabled: true });
      else await uiActions.showSource({ source: true });
      const wc = holder.view.webContents;
      const before = readDisk(file);
      await wait(
        `(() => {
        const el = document.querySelector('${selector}');
        if (!el?.clientWidth || !el.clientHeight) return false;
        const value = window.htmlEditor
          ? window.htmlEditor.source()
          : window.ctx.editor.getEditor().getModel()?.getValue();
        return value?.replace(/\\r\\n?/g, '\\n') === ${JSON.stringify(before)};
      })()`,
        100,
        wc,
      );
      // Wait for the shell to apply the new split bounds and editor layout.
      await wait("document.querySelector('#editModeBtn').classList.contains('selected') === " + split);
      await pause(500);
      const pos = await wc.executeJavaScript(`(() => {
        const el = document.querySelector('${selector}');
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + 15), y: Math.round(r.top + 12) };
      })()`);
      const editorFocused = 'window.htmlEditor ? document.activeElement.matches(".cm-content") : window.ctx.editor.getEditor().hasTextFocus()';
      // Windows can briefly keep focus on the startup window. Only retry the
      // initial click. Input must retain focus on its own between keystrokes.
      for (let i = 0; i < 5; i++) {
        win.focus();
        wc.focus();
        for (const type of ['mouseDown', 'mouseUp']) {
          wc.sendInputEvent({ type, ...pos, button: 'left', clickCount: 1 });
        }
        await pause(150);
        if (await wc.executeJavaScript(editorFocused)) break;
      }
      assert.ok(await wc.executeJavaScript(editorFocused), 'Editor did not accept initial click: ' + file);
      await pause(200);
      const typed = split ? 'xyz' : 'abc';
      for (const keyCode of typed) {
        for (const type of ['keyDown', 'char', 'keyUp']) wc.sendInputEvent({ type, keyCode });
        // Allow the selection change and subsequent layout refresh between keys.
        await pause(180);
        assert.ok(wc.isFocused(), `Editor lost focus while typing in ${file}`);
      }
      const after = await holder.getSource();
      assert.ok(after.includes(typed), `Missing input "${typed}" in ${file}`);
      assert.equal(after.length, before.length + typed.length, file);
      const shortcut = (keyCode) => {
        for (const type of ['keyDown', 'keyUp']) {
          wc.sendInputEvent({ type, keyCode, modifiers: ['control'] });
        }
      };
      shortcut('S');
      for (let i = 0; i < 15 && readDisk(file) !== after; i++) await pause(50);
      assert.equal(readDisk(file), after, `Ctrl+S failed in ${file}`);
      if (split) {
        shortcut('E');
        await wait('!document.querySelector("#editModeBtn").classList.contains("selected")');
        assert.equal(workspace.editMode, false);
      }
    };
    const mdView = workspace._rendererFor(mdNote.filePath);
    await testTyping(mdNote.filePath, mdView, '.monaco-editor .view-lines', true);
    await testTyping(mdNote.filePath, mdView, '.monaco-editor .view-lines', false);
    await uiActions.openDoc({ file: refMd.filePath });
    await uiActions.openDoc({ file: htmlDest });
    const htmlView = workspace._htmlFor(htmlDest);
    await uiActions.arrange({ preset: 'wide' });
    await uiActions.activatePreview({ file: refMd.filePath });
    await uiActions.activatePreview({ file: htmlDest });
    await testTyping(htmlDest, htmlView, '.cm-content', true);
    await uiActions.arrange({ preset: 'single' });
    await testTyping(htmlDest, htmlView, '.cm-content', false);
    await wait('document.querySelectorAll(".doc-tab").length === 3');

    await uiActions.arrange({ preset: 'wide' });
    assert.equal(await workspace._rendererFor(mdNote.filePath).getSource(), readDisk(mdNote.filePath));
    await uiActions.setEditMode({ enabled: true });
    await pause(1100);
    const captureComposited = async (outFile) => {
      const img =
        typeof win.capturePage === 'function' ? await win.capturePage() : await win.webContents.capturePage();
      fs.writeFileSync(outFile, img.resize({ width: 1280 }).toPNG());
    };
    await captureComposited(path.join(profile, 'wide-split.png'));
    const activeHtmlHolder = workspace._htmlFor(htmlDest);
    const mdHolder = workspace._rendererFor(mdNote.filePath);
    assert.ok(activeHtmlHolder?.view, 'HTMLEditor WebContentsView should be active');
    assert.ok(mdHolder?.view, 'YankNote WebContentsView should be active');
    fs.writeFileSync(
      path.join(profile, 'html-editor-view.png'),
      (await activeHtmlHolder.view.webContents.capturePage()).resize({ width: 960 }).toPNG(),
    );
    fs.writeFileSync(
      path.join(profile, 'yanknote-view.png'),
      (await mdHolder.view.webContents.capturePage()).resize({ width: 640 }).toPNG(),
    );

    // Verify HTML static preview & background turn replacement
    assert.ok(workspace.activeFile.endsWith('海岸手记.html'));
    const htmlSourceBefore = await workspace.agentSource(htmlDest);
    assert.ok(htmlSourceBefore.includes('海岸手记'));

    // 4. Open Notes Agent (left plugin rail) and verify 21 MCP tools & background replace_range
    await uiActions.togglePlugin({ id: 'notes-agent' });
    await wait('!document.querySelector("#leftPluginPane").hidden');
    await pause(500);

    const agentPanel = openedPlugins.get('notes-agent');
    assert.ok(agentPanel?.view, 'Notes Agent WebContentsView should be mounted');
    const agentCall = (msg) =>
      agentPanel.view.webContents.executeJavaScript(
        `window.webkit.messageHandlers.notesPlugin.postMessage(${JSON.stringify(msg)})`,
      );

    const wsCtx = await agentCall({ method: 'getWorkspace' });
    assert.equal(wsCtx.workspace.roots.length, 1);
    const wsKey = wsCtx.workspace.roots[0].key;
    const mcp = (name, args, turnID = '11111111-1111-4111-8111-111111111111') =>
      agentCall({
        method: 'workspaceRequest',
        params: { id: wsCtx.workspace.id, turnID, name, args },
      });

    // Test workspace_list, workspace_categories, workspace_sidebar, sidebar_history, sidebar_undo
    const listed = await mcp('workspace_list', {});
    assert.equal(listed.entries.length, 3);

    const catsBefore = await mcp('workspace_categories', { workspace: wsKey });
    assert.equal(catsBefore.matchedCategories, 1);

    const createdSidebar = await mcp('workspace_sidebar', {
      workspace: wsKey,
      operation: 'create',
      targetID: 'root',
      name: 'AI 归档',
      icon: 'sparkles',
      colorHex: '#6741D9',
      version: catsBefore.versions[wsKey],
    });
    assert.ok(createdSidebar.changed);
    assert.equal(store.sidebarTree().categories.length, 2);

    const hist = await mcp('sidebar_history', {});
    assert.equal(hist.totalTurns, 1);
    await mcp('sidebar_undo', { turnID: '11111111-1111-4111-8111-111111111111' });
    assert.equal(store.sidebarTree().categories.length, 1);

    // Test document_outline & reveal_range
    const outline = await mcp('document_outline', {});
    assert.ok(outline.entries.length >= 1);

    // Capture full-document edit grant on HTML tab, switch to Markdown tab, and apply background edit!
    const htmlGrant = await agentCall({ method: 'getSelection', params: { scope: 'document' } });
    await uiActions.openDoc({ file: mdNote.filePath });
    assert.ok(workspace.activeFile.endsWith('设计笔记.md'));

    const replaced = await agentCall({
      method: 'replaceSelection',
      params: {
        token: htmlGrant.token,
        text: htmlGrant.text.replace('海岸手记', '海岸手记 · 已由后台更新'),
      },
    });
    assert.ok(replaced.applied);
    assert.ok(fs.readFileSync(htmlDest, 'utf8').includes('海岸手记 · 已由后台更新'));

    // 5. Open Notes Scripts (right plugin rail) simultaneously & test CategoryEditor modal screenshot
    await uiActions.togglePlugin({ id: 'notes-scripts' });
    await wait('!document.querySelector("#rightPluginPane").hidden');
    await pause(900);
    await captureComposited(path.join(profile, 'both-plugins.png'));
    fs.writeFileSync(
      path.join(profile, 'agent-view.png'),
      (await agentPanel.view.webContents.capturePage()).resize({ width: 420 }).toPNG(),
    );

    const scriptsPanel = openedPlugins.get('notes-scripts');
    assert.ok(scriptsPanel?.view, 'Notes Scripts WebContentsView should be mounted');
    const scriptCount = await scriptsPanel.view.webContents.executeJavaScript(
      '(window.notesScriptCatalog?.length || 0) + (window.notesScriptCommands?.length || 0)',
    );
    assert.ok(scriptCount > 20, 'Notes Scripts catalog should load >20 commands');

    // Open CategoryEditor Modal and capture screenshot
    win.webContents.send('pw-edit-category', {
      workspaceKey: store.key,
      category: store.sidebarTree().categories[0],
      parent: null,
    });
    await wait('document.querySelector("#modalDialog").open === true');
    await pause(250);
    fs.writeFileSync(
      path.join(profile, 'category-editor.png'),
      (await win.webContents.capturePage()).resize({ width: 1200 }).toPNG(),
    );
    await js('document.querySelector("#modalDialog").close()');

    // Open WebDAV Modal and verify
    win.webContents.send('pw-open-dav', {});
    await wait('document.querySelector("#modalDialog").open === true');
    await pause(200);
    fs.writeFileSync(
      path.join(profile, 'webdav-modal.png'),
      (await win.webContents.capturePage()).resize({ width: 1200 }).toPNG(),
    );
    // Exercise setup, saved settings and one-click sync through the actual dialog.
    const parent = path.join(profile, 'account-notes');
    const file = path.join(parent, '听课笔记', 'cme295.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '课程');
    ctx.selectedParents.add(parent);
    const options = {
      address: 'https://example.test/notes/',
      user: 'test',
      password: 'test',
      parent,
      remember: false,
      auto: false,
    };
    const remote = new Map();
    const savedFetch = global.fetch;
    const chooseParent = uiActions.chooseParent;
    let requests = 0;
    global.fetch = async (url, init) => {
      requests++;
      assert.equal(url.origin, 'https://example.test');
      const login = Buffer.from(init.headers.Authorization.slice(6), 'base64').toString();
      if (!['test:test', 'second:test'].includes(login)) {
        return new Response(null, { status: 401 });
      }
      if (init.method === 'PROPFIND') {
        const xml =
          '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/notes/</d:href>' +
          '<d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>' +
          '</d:response></d:multistatus>';
        return new Response(xml, { status: 207 });
      }
      assert.ok(['MKCOL', 'PUT'].includes(init.method));
      remote.set(decodeURIComponent(url.pathname), init.body);
      return new Response(null, { status: 201 });
    };
    try {
      const click = (name) => js(`document.querySelector('#dav${name}').click()`);
      const fill = (name, value) => js(`document.querySelector('#dav${name}').value = ${JSON.stringify(value)}`);
      const ready = (label) => wait(`document.querySelector('#davSubmit')?.textContent === ${JSON.stringify(label)}
        && !document.querySelector('#davSubmit').disabled`);
      const setup = async () => {
        await ready('连接并同步');
        await fill('Address', options.address);
        await fill('User', options.user);
        await fill('Password', options.password);
      };
      await setup();
      const fresh = uiActions.defaultDavParent();
      assert.equal(path.dirname(fresh), profile);
      await fill('Password', 'wrong');
      await click('Submit');
      await wait('document.querySelector(".dav-results.error")?.textContent.includes("401")');
      assert.equal(fs.existsSync(fresh), false);
      assert.equal(uiActions.davAccounts().length, 0);
      await fill('Password', options.password);
      await click('Submit');
      await ready('立即同步');
      const [linked] = uiActions.davAccounts();
      assert.equal(linked.parent, fresh);
      assert.ok(linked.auto && linked.saved && linked.bidirectional);
      assert.ok(!('secret' in linked));
      assert.ok([...stores.values()].some((st) => st.root === fresh));
      assert.ok(await js('document.querySelector("#davSetup").hidden && !document.querySelector("#davPassword").value'));
      const count = requests;
      await click('Auto');
      await ready('立即同步');
      assert.equal(uiActions.davAccounts()[0].auto, false);
      assert.equal(requests, count, 'changing automatic sync does not start a transfer');
      const persisted = JSON.parse(fs.readFileSync(path.join(profile, 'windows.json'), 'utf8'));
      assert.equal(persisted.davAccounts[linked.id].auto, false);
      assert.ok(persisted.davAccounts[linked.id].secret && !('password' in persisted.davAccounts[linked.id]));
      await assert.rejects(uiActions.syncDavNow({ id: linked.id, scheduled: true }), /自动同步/);
      await uiActions.syncDavNow({ id: linked.id });
      assert.equal(uiActions.davAccounts()[0].auto, false);
      await click('Auto');
      await ready('立即同步');
      assert.equal(uiActions.davAccounts()[0].auto, true);
      assert.deepEqual(await uiActions.syncDavNow({ id: linked.id, scheduled: true }), []);
      await click('Cancel');
      const note = path.join(fresh, '新建目录', '笔记.md');
      fs.mkdirSync(path.dirname(note));
      fs.writeFileSync(note, '一键同步');
      await click('SyncBtn');
      await wait('!document.querySelector("#davSyncBtn").disabled');
      assert.equal(remote.get('/notes/新建目录/笔记.md')?.toString(), '一键同步');
      await click('QuickBtn');
      await wait('document.querySelector("#modalDialog").open');
      await ready('立即同步');
      await pause(200);
      fs.writeFileSync(path.join(profile, 'webdav-linked.png'), (await win.webContents.capturePage()).toPNG());
      await js('document.querySelector("#davMore").open = true');
      await click('Forget');
      await ready('解除连接');
      assert.equal(uiActions.davAccounts().length, 1);
      await click('Submit');
      await wait('!document.querySelector("#modalDialog").open');
      assert.equal(uiActions.davAccounts().length, 0);
      assert.equal(fs.readFileSync(note, 'utf8'), '一键同步');
      assert.notEqual(uiActions.defaultDavParent(), fresh);

      // Choosing an existing folder must always show a review before uploading.
      remote.clear();
      uiActions.chooseParent = () => parent;
      await click('QuickBtn');
      await wait('document.querySelector("#modalDialog").open');
      await setup();
      await click('Choose');
      await ready('验证并预览');
      await click('Remember');
      assert.equal(await js('document.querySelector("#davAuto").checked'), false);
      await click('Submit');
      await ready('确认双向同步');
      assert.equal(remote.size, 0);
      assert.ok(await js('document.querySelector(".dav-results").textContent.includes("听课笔记/cme295.md")'));
      await pause(200);
      fs.writeFileSync(path.join(profile, 'webdav-confirm.png'), (await win.webContents.capturePage()).toPNG());
      await click('Pull');
      await ready('预览更改');
      const [download] = uiActions.davAccounts();
      assert.equal(remote.size, 0);
      assert.equal(download.bidirectional, false);
      assert.throws(() => uiActions.setDavAuto({ id: download.id, enabled: true }), /双向同步/);
      await assert.rejects(uiActions.syncDavNow({ id: download.id, password: 'test' }), /预览/);
      await js('document.querySelector("#davPrompt input").value = "test"');
      await click('Submit');
      await ready('确认双向同步');
      await click('Submit');
      await ready('立即同步');
      assert.equal(remote.get('/notes/听课笔记/cme295.md').toString(), '课程');
      const [account] = uiActions.davAccounts();
      assert.equal(account.parent, parent);
      assert.equal(account.saved, false);
      await assert.rejects(
        uiActions.sync({ mode: 'both', options: { ...options, scheduled: true } }),
        /自动同步/,
      );
      assert.ok(!('secret' in account));
      await click('Cancel');
      win.webContents.send('pw-open-dav', {});
      await wait('document.querySelector("#modalDialog").open');
      await wait('document.querySelector("#davParent")?.textContent === ' + JSON.stringify(parent));
      await js('document.querySelector("#davMore").open = true');
      await click('Add');
      await setup();
      await click('Submit');
      await wait('document.querySelector(".dav-results.error")?.textContent.includes("已连接")');
      await fill('User', 'second');
      await click('Choose');
      await ready('验证并预览');
      await click('Submit');
      await wait('document.querySelector(".dav-results.error")?.textContent.includes("不能重叠")');
      await click('Cancel');
      await ready('立即同步');
      await click('Add');
      await setup();
      await fill('User', 'second');
      await click('Submit');
      await ready('立即同步');
      assert.equal(uiActions.davAccounts().length, 2);
      assert.ok(await js('!document.querySelector("#davPicker").hidden && document.querySelector("#davSyncBtn").hidden'));
      await fill('Picker', account.id);
      await js('document.querySelector("#davPicker").dispatchEvent(new Event("change"))');
      await wait('document.querySelector("#davParent").textContent === ' + JSON.stringify(parent));
      assert.equal(await js('document.querySelector("#davPassword").value'), '');
      assert.equal(await js('document.querySelector("#davPrompt").hidden'), false);
      await js('document.querySelector("#modalDialog").close()');
    } finally {
      uiActions.chooseParent = chooseParent;
      global.fetch = savedFetch;
    }
    fs.writeFileSync(path.join(profile, 'result.txt'), 'PASS');
    code = 0;
  } catch (err) {
    console.error(err);
    fs.writeFileSync(path.join(profile, 'result.txt'), String(err?.stack || err));
  } finally {
    win.destroy();
    app.exit(code);
  }
};
