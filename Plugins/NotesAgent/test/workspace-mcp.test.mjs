import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createEditorTool } from '../runtime/editor-tools.mjs';
import { workspaceTools } from '../runtime/workspace-tools.mjs';
import { stepTitle } from '../vendor/zotero-agent/src/ui/steptitle.ts';

const samples = {
  workspace_compare: { workspace: 'w1', otherWorkspace: 'w2', filter: 'conflicts', paths:['A.md'] },
  workspace_copy: { workspace: 'w1', destinationWorkspace:'w2', paths:['A.md','B.html'], includeAttachments:true, dryRun:true },
  workspace_links: { workspace:'w1', path:'A.md', backlinks: false },
  sidebar_history: {}, sidebar_undo: { turnID: 'turn' },
  document_outline: { tabID:'tab', tag:'button' }, get_active_document:{offset:0},
  list_selections: {}, get_selection: {}, list_open_tabs: {},
  reveal_range: {text:'内容', occurrence:2}, set_selection: { revision:'rev',from:0,to:2 }
};
const mutates = new Set(['workspace_copy','sidebar_undo','reveal_range','set_selection']);
const rpc = (tool,name,args) => tool.rpc({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}).then(r=>r.result);

test('expanded MCP tools enforce each turn grant on Codex, Claude and the actual RPC dispatch', async () => {
  const tool = createEditorTool('http://127.0.0.1');
  for (const mode of ['read','write']) {
    let delivered = 0;
    tool.begin(message => {
      assert.equal(message.t,'workspace_request');
      delivered++;
      tool.respond(message.id,undefined,{name:message.name,args:message.args});
      return true;
    },false,mode);
    for (const [name,args] of Object.entries(samples)) {
      const spec = workspaceTools.find(t=>t.name === name);
      assert.equal(spec.annotations.readOnlyHint,!mutates.has(name));
      const allowed = mode === 'write' || !mutates.has(name);
      const title = 'mcp.pmaster_note_editor.' + name;
      assert.notEqual(stepTitle(title),title);
      assert.equal(tool.mayApprove({backend:'codex',isMcp:true,title}),allowed);
      assert.equal(tool.mayApprove({backend:'claude-code',name:'mcp__pmaster_note_editor__'+name}),allowed);
      assert.equal(tool.mayApprove({backend:'codex',isMcp:false,title}),false);
      const result = await rpc(tool,name,Object.keys(args).length ? args : undefined);
      if (!allowed) assert.equal(result.isError,true);
      else assert.deepEqual(JSON.parse(result.content[0].text),{name,args});
    }
    assert.equal(delivered,Object.keys(samples).length - (mode === 'read' ? mutates.size : 0));
    assert.equal((await rpc(tool,'replace_range',{text:'no edit lease'})).isError,true);
    tool.end();
    assert.equal((await rpc(tool,'get_selection',{})).isError,true);
  }
});

test('reject malformed or ambiguous tools before calling the Mac app', async () => {
  const tool = createEditorTool('http://127.0.0.1');
  let delivered = 0;
  tool.begin(()=>{ delivered++; return false; },false,'write');
  for (const [name,args] of [
    ['workspace_copy',{...samples.workspace_copy,paths:[]}],
    ['workspace_copy',{...samples.workspace_copy,overwrite:true}],
    ['workspace_copy',{...samples.workspace_copy,turnID:'forgery'}],
    ['workspace_compare',{filter:'unknown'}], ['sidebar_undo',{}],
    ['document_outline',{tabID:'x',path:'A.md'}], ['document_outline',{workspace:'w1'}],
    ['reveal_range',{text:'',occurrence:1}], ['reveal_range',{text:'a',occurrence:0}],
    ['set_selection',{text:'b',from:0,to:1}], ['set_selection',{from:1,to:1,revision:'r'}],
    ['set_selection',{from:0,to:2}], ['list_selections',{offset:-1}],
    ['list_open_tabs',{path:'/secret'}], ['get_selection',{token:'fake'}],
  ]) assert.equal((await rpc(tool,name,args)).isError,true,name);
  assert.equal(delivered,0);
  tool.end();
});

test('live ranges stay separate from per-chat snapshot lists, supplements and host-issued turn identifiers', async () => {
  const window = new EventTarget();
  window.parent = window;
  window.setInterval = () => 1;
  window.clearInterval = () => {};
  const document = new EventTarget();
  document.visibilityState = 'visible';
  globalThis.window = window;
  globalThis.document = document;
  let workspace = {id:'first',roots:[{key:'w1',name:'A'}],name:'A'};
  let followFocus = true;
  window.webkit = {messageHandlers:{notesPlugin:{async postMessage({method,params}) {
    if (method === 'getActiveDocument') return {workspace,document:null};
    if (method === 'getWorkspace') return {workspace};
    assert.equal(method,'workspaceRequest');
    return params;
  }}}};
  const {createSources} = await import('../web/sources.ts');
  const sources = createSources(()=>({followFocus,attachSelection:true}));
  try {
    sources.connect();
    await setImmediate();
    const first = {id:'selection:one',kind:'selection',selectionSource:'preview',label:'A.md',text:'first'};
    const second = {id:'tab:two',kind:'selection',label:'B.html',text:'second'};
    const a = await sources.captureWorkspace(false,[first,second]);
    const b = await sources.captureWorkspace(true,[second]);
    first.text = 'edited later';
    const list = await a.request('list_selections',{});
    assert.deepEqual(list.entries.map(e=>[e.text,e.kind]),[['first','selection'],['second','document']]);
    assert.equal(list.entries[0].source,'preview');
    assert.equal(list.entries[0].documentID,'one');
    assert.equal((await b.request('list_selections',{})).entries.length,1);
    a.addReferences([first,...Array.from({length:20},(_,i)=>({...second,id:'tab:'+i,text:'X'.repeat(6000)}))]);
    const updated = await a.request('list_selections',{});
    assert.equal(updated.entries[0].text,'edited later');
    assert.equal(updated.totalEntries,22);
    assert.equal(updated.nextOffset,15);
    const more = await a.request('list_selections',{offset:updated.nextOffset});
    assert.equal(more.entries.length,7);
    assert.equal(more.entries[0].truncated,true);
    assert.equal((await b.request('list_selections',{})).entries.length,1);
    const live = await a.request('get_selection',{});
    const other = await b.request('get_selection',{});
    assert.match(live.turnID,/^[\da-f-]{36}$/i);
    assert.equal(live.turnID,(await a.request('workspace_sidebar',{})).turnID);
    assert.notEqual(live.turnID,other.turnID);
    for (const [name,args] of Object.entries(samples)) {
      if (mutates.has(name)) await assert.rejects(b.request(name,args),/仅问答/);
      else await b.request(name,args);
    }
    followFocus = false;
    await assert.rejects(a.request('get_active_document',{}),/跟随/);
    assert.equal((await a.request('document_outline',{workspace:'w1',path:'A.md'})).name,'document_outline');
    workspace = {id:'new',name:'',roots:[]};
    window.dispatchEvent(new Event('pmaster-note-context-change'));
    await setImmediate();
    await assert.rejects(a.request('list_selections',{}),/已变化/);
    assert.equal(sources.editorContext().hasWorkspace,false);
  } finally {
    sources.dispose();
    delete globalThis.window;
    delete globalThis.document;
  }
});
