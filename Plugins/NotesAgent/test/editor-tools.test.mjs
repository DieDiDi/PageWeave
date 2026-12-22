import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startNotesAgent } from '../server.mjs';

test('PMaster editor tool permits one acknowledged replacement per authorized prompt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'notes-agent-editor-'));
  let mcp;
  const runtime = {
    workspace: directory,
    async start(options) {
      mcp = (method, params, headers = options.editorMcp.headers) => fetch(options.editorMcp.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...Object.fromEntries(headers.map(h => [h.name, h.value])) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(5_000),
      });
      return {
        sessionId: 'mock-session', backend: 'codex', supportsEditorEdits: true,
        models: () => [], modes: () => [], efforts: () => [],
        currentModel: () => undefined, currentMode: () => undefined, currentEffort: () => undefined,
        defaultModel: () => undefined, on: () => () => {},
        async prompt(input) {
          const call = value => mcp('tools/call', { name: 'replace_range', arguments: { text: value } })
            .then(response => response.json()).then(reply => reply.result);
          if (input.text === 'write' || input.text === 'read') {
            const invoke = (name, args) => mcp('tools/call', { name, arguments:args }).then(r=>r.json()).then(r=>r.result);
            const access = input.text === 'write';
            assert.equal(options.approveEditorTool({backend:'codex', isMcp:true, title:'mcp.pmaster_note_editor.workspace_write'}), access);
            assert.equal(options.approveEditorTool({backend:'codex', isMcp:true, title:'mcp.pmaster_note_editor.workspace_categories'}), true);
            assert.equal(options.approveEditorTool({backend:'claude-code', name:'mcp__pmaster_note_editor__workspace_sidebar'}), access);
            const list = await invoke('workspace_categories', {workspace:'right',name:'Projects'});
            assert.equal(JSON.parse(list.content[0].text).versions.right, 'tree1');
            const filing = {workspace:'right',version:'tree1',operation:'assign',paths:['A.md','B.html'],targetID:'root'};
            for (const patch of [{operation:'open_workspace'}, {paths:[]}, {paths:[false]}, {paths:'A.md'}, {paths:['']}, {root:'/'}]) {
              assert.equal((await invoke('workspace_sidebar', {...filing,...patch})).isError, true);
            }
            const moved = await invoke('workspace_sidebar', filing);
            if (access) assert.equal(JSON.parse(moved.content[0].text).moved,2);
            else assert.equal(moved.isError,true);
            assert.equal((await invoke('workspace_read', {path:'x',offset:-1})).isError, true);
            const read = await invoke('workspace_read', {path:'other.css'});
            assert.equal(JSON.parse(read.content[0].text).version,'v1');
            const write = await invoke('workspace_edit', {path:'other.css',version:'v1',oldText:'red',newText:'green'});
            if (access) {
              assert.equal(JSON.parse(write.content[0].text).version, 'v2');
              assert.equal((await call('精准选区')).isError, undefined);
            } else assert.equal(write.isError,true);
            return;
          }
          if (input.text === 'unauthorized') {
            assert.equal((await call('blocked')).isError, true);
            return;
          }
          const result = await call(input.text === 'html' ? '<h1>HTML 更新</h1>' : '**新文字**');
          if (input.text === 'stale') {
            assert.equal(result.isError, true);
            assert.equal(result.content[0].text, '原选区已变化。');
          } else {
            assert.equal(result.content[0].text, '{"applied":true}');
          }
          assert.equal((await call('blocked retry')).isError, true);
        },
        async close() {},
      };
    },
  };
  const app = await startNotesAgent({ port: 0, dataDir: directory, runtime, editorTools: true });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const post = (path, body) => fetch(app.url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
  });
  const { connectionId, supportsEditorEdits } = await (await post('/api/agent/start', {
    backend: 'codex', brief: 'Mock editor conversation.',
  })).json();
  assert.equal(supportsEditorEdits, true);
  const act = (method, args) => post('/api/agent/action', { connectionId, method, args });
  assert.equal((await mcp('tools/list', {}, [])).status, 403);
  const listed = await (await mcp('tools/list')).json();
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['replace_range', 'workspace_categories', 'workspace_sidebar', 'workspace_list', 'workspace_search', 'workspace_read', 'workspace_write', 'workspace_edit', 'workspace_trash',
    'workspace_compare', 'sidebar_history', 'sidebar_undo', 'workspace_links', 'workspace_copy', 'document_outline',
    'get_selection', 'list_selections', 'get_active_document', 'list_open_tabs', 'reveal_range', 'set_selection']);
  const stream = await fetch(app.url + '/api/agent/events?connectionId=' + connectionId, {
    signal: AbortSignal.timeout(5_000),
  });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  const nextEditorEvent = async () => {
    for (;;) {
      const separator = buffer.indexOf('\n\n');
      if (separator < 0) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += chunk.value;
        continue;
      }
      const frame = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      if (frame.startsWith('data: ')) return JSON.parse(frame.slice(6));
    }
  };
  assert.equal((await act('prompt', { input: { text: 'unauthorized' } })).status, 200);
  for (const text of ['edit', 'stale', 'html']) {
    const prompt = act('prompt', { input: { text }, editorEdit: true });
    const event = await nextEditorEvent();
    assert.equal(event.t, 'editor_replace');
    assert.equal(event.text, text === 'html' ? '<h1>HTML 更新</h1>' : '**新文字**');
    assert.equal((await act('editorResult', { id: 'unrelated-request', applied: true })).status, 200);
    assert.equal((await act('editorResult', {
      id: event.id, applied: text !== 'stale', error: '原选区已变化。',
    })).status, 200);
    assert.equal((await prompt).status, 200);
  }
  for (const workspace of ['read', 'write']) {
    const prompt = act('prompt', { input: { text:workspace }, workspace, editorEdit:workspace === 'write' });
    const listing = await nextEditorEvent();
    assert.equal(listing.name,'workspace_categories');
    await act('workspaceResult', { id:listing.id, result:{versions:{right:'tree1'}} });
    if (workspace === 'write') {
      const filing = await nextEditorEvent();
      assert.equal(filing.name,'workspace_sidebar');
      assert.deepEqual(filing.args.paths,['A.md','B.html']);
      await act('workspaceResult', { id:filing.id, result:{moved:2} });
    }
    const read = await nextEditorEvent();
    assert.equal(read.t,'workspace_request');
    assert.equal(read.name,'workspace_read');
    await act('workspaceResult', { id:read.id, result:{version:'v1'} });
    if (workspace === 'write') {
      const write = await nextEditorEvent();
      assert.equal(write.name,'workspace_edit');
      await act('workspaceResult', { id:write.id, result:{version:'v2'} });
      const edit = await nextEditorEvent();
      assert.equal(edit.text,'精准选区');
      await act('editorResult', { id:edit.id, applied:true });
    }
    assert.equal((await prompt).status,200);
    const revoked = await (await mcp('tools/call',{name:'workspace_list',arguments:{}})).json();
    assert.equal(revoked.result.isError,true);
  }
  await reader.cancel();
});
