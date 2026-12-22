import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';

test('PMaster preview changes refresh the attached text and edits use the matching Markdown range', async () => {
  const window = new EventTarget();
  window.parent = window;
  window.setInterval = () => 1;
  window.clearInterval = () => {};
  const document = new EventTarget();
  document.visibilityState = 'visible';
  globalThis.window = window;
  globalThis.document = document;

  let note = { id: 'fixture', title: 'Demo.md', text: 'An **example** and a reference.' };
  let workspace = { id:'first', name:'A', path:'/A' };
  let currentRevision;
  let replacement;
  const released = [];
  window.webkit = { messageHandlers: { notesPlugin: {
    async postMessage({ method, params }) {
      if (method === 'getActiveDocument') return { document: note, workspace };
      if (method === 'getWorkspace') return { workspace };
      if (method === 'workspaceRequest') return params;
      if (method === 'releaseSelection') { released.push(params.token); return {}; }
      if (method === 'getSelection') {
        return { scope: params.scope, documentID: note.id, token: 'bound-token',
          text: params.scope === 'document' ? note.text : 'An **example**', selectionRevision: currentRevision };
      }
      assert.equal(method, 'replaceSelection');
      replacement = params;
      return { applied: true };
    },
  } } };

  const { createSources } = await import('../web/sources.ts');
  const sources = createSources(() => ({ followFocus: true, attachSelection: true }));
  try {
    sources.connect();
    await setImmediate();
    const refresh = async (patch) => {
      note = { ...note, ...patch };
      window.dispatchEvent(new Event('pmaster-note-context-change'));
      await setImmediate();
      return sources.editorContext().selection;
    };
    const first = await sources.captureWorkspace(false);
    workspace = { id:'second', name:'B', path:'/B' };
    await refresh({});
    await assert.rejects(first.request('workspace_read', {path:'a'}));
    const second = await sources.captureWorkspace(false);
    assert.equal((await second.request('workspace_write', {path:'a', content:'hello'})).id,'second');
    await assert.rejects(second.request('workspace_write', {path:'a',content:'bad'},()=>false));
    const readOnly = await sources.captureWorkspace(true);
    await assert.rejects(readOnly.request('workspace_trash', {path:'a', version:'v'}));
    assert.equal((await readOnly.request('workspace_categories', { name:'Projects' })).id, 'second');
    await assert.rejects(readOnly.request('workspace_sidebar', {workspace:'second',operation:'assign',paths:['a'],targetID:'root',version:'v'}));
    const unmapped = await refresh({
      selection: 'An example', selectionSource: 'preview', editableSelection: false, previewUnmapped: true,
    });
    assert.equal(unmapped?.text, 'An example');
    assert.equal(unmapped.previewUnmapped, true);
    await assert.rejects(sources.captureEditorEdit('selection', [unmapped]));

    const mapped = await refresh({
      editableSelection: true, previewUnmapped: false, selectionRevision: 'revision-1',
    });
    currentRevision = 'new-range-with-same-text';
    await assert.rejects(sources.captureEditorEdit('selection', [mapped]));
    assert.deepEqual(released, ['bound-token']);
    currentRevision = 'revision-1';
    const target = await sources.captureEditorEdit('selection', [mapped]);
    assert.equal(target.text, 'An **example**');
    await refresh({id: 'another', title: 'B.md', selection: undefined});
    assert.equal(target.title, 'Demo.md');
    await target.replace('An **updated example**');
    await target.release();
    await assert.rejects(target.replace('replay'));
    assert.equal(released.length, 1);
    assert.deepEqual(replacement, { token: 'bound-token', text: 'An **updated example**' });
    assert.equal(await refresh({ selection: undefined }), undefined);
    await refresh({ title: "页面.HTM", text: "<h1>原文</h1>", canEditDocument: true });
    const page = await sources.captureEditorEdit("document", []);
    assert.equal(page.format, "html");
    assert.equal(page.text, "<h1>原文</h1>");
    await page.replace("<h1>更新</h1>");
    assert.equal(replacement.text, "<h1>更新</h1>");
    const unused = await sources.captureEditorEdit("document", []);
    await unused.release();
    await unused.release();
    assert.equal(released.length, 2);
    await assert.rejects(unused.replace('after end'));
  } finally {
    sources.dispose();
    delete globalThis.window;
    delete globalThis.document;
  }
});
