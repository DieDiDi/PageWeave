import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { openPanelStore } from '../runtime/panel-store.mjs';
import { AcpAgentSession } from '../vendor/zotero-agent/src/agent/session.ts';
import { historyEvent } from '../vendor/zotero-agent/src/agent/tool-history.ts';
import { replay } from '../vendor/zotero-agent/src/ui/transcript.ts';
import { Persister } from '../vendor/zotero-agent/src/ui/persist.ts';
import { env } from '../vendor/zotero-agent/src/ui/dom.ts';
import { createEditorTool } from '../runtime/editor-tools.mjs';

const session = { id: 'test', title: '测试文档', backend: 'codex', cwd: '/example', agentSessionId: 'sid', updatedAt: 1 };
const start = { t: 'turn_start', turn: 'a' };
const done = { t: 'turn_end', turn: 'a', stop: 'end_turn' };
const text = delta => ({ t: 'text', turn: 'a', delta });
const input = content => ({ server: 'pmaster_note_editor', tool: 'workspace_write',
  arguments: { workspace: 'ws-a', path: 'd/a.log', encoding: 'base64', content } });
const tool = (id, raw, status = 'running') => ({
  t: 'tool', id: 'step-' + id, kind: 'other', title: 'mcp.pmaster_note_editor.workspace_write',
  turn: 'a', status, ...(raw ? { input: raw } : {}),
});
function profile(t, data) {
  const dir = mkdtempSync(join(tmpdir(), 'pageweave-history-'));
  let db;
  t.after(() => {
    db?.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const path = join(dir, 'panel-storage.json');
  if (data) writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
  db = openPanelStore(dir);
  return { dir, path, db, reopen() { db.close(); return db = openPanelStore(dir); } };
}

test('migrate once with intact settings, metadata and order, skip corrupt records, never restore deleted chats', t => {
  const big = input('A'.repeat(1_898_876));
  const events = [start, tool(1,big), text('before'), tool(1,big), tool(1,big,'done'), text('after'), done];
  const old = {
    settings: JSON.stringify({ backend:'codex' }), background: JSON.stringify('image'),
    'session:test': JSON.stringify({ session, events }), 'session:bad': '{',
  };
  const f = profile(t, old);
  assert.equal(f.db.values().settings, old.settings);
  assert.equal(f.db.values().background, old.background);
  assert.match(f.db.values()._migrationWarning, /1 条/);
  assert.equal(JSON.stringify(f.db.values()).includes('AAAAAA'), false);
  assert.deepEqual(f.db.list(), [session]);
  const before = f.db.history({op:'load', id:session.id});
  assert.equal(before.events.length, 5);
  assert.equal(before.events[1].input.arguments.bytes, 1_424_157);
  assert.equal(before.events[1].status, 'done');
  assert.deepEqual(replay(before.events), replay(events.map(historyEvent)));
  assert.ok(JSON.stringify(before.events).length < 1_000);
  const database = join(f.dir, 'panel-storage.sqlite');
  if (process.platform === 'win32') {
    // Windows exposes a synthetic mode. Compare the inherited ACL with the original private file.
    const acl = file => execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', '[IO.File]::GetAccessControl($env:PW_TEST_FILE).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access)',
    ], { env: { ...process.env, PW_TEST_FILE: file }, encoding: 'utf8', windowsHide: true }).trim();
    const original = acl(f.path);
    assert.ok(original.includes('D:'));
    assert.equal(acl(database), original);
  } else {
    assert.equal(statSync(database).mode & 0o777, 0o600);
  }
  assert.equal(readFileSync(f.path, 'utf8'), JSON.stringify(old));
  const next = f.reopen();
  assert.deepEqual(next.history({op:'load', id:session.id}), before);
  next.history({op:'delete',id:session.id});
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(f.path)), 'session:test'),false);
  assert.deepEqual(f.reopen().list(), []);
  f.reopen().history({op:'clear'});
  assert.deepEqual(JSON.parse(readFileSync(f.path)), { settings:old.settings, background:old.background });
});

test('a malformed preference or unknown legacy event cannot prevent valid conversations from opening',t=>{
  const legacy={
    settings:'{',background:'[]',
    'session:test':JSON.stringify({session,events:[start,done]}),
    'session:invalid':JSON.stringify({session:{...session,id:'invalid'},events:[{t:'unknown'}]}),
  };
  const {db,path}=profile(t,legacy);
  assert.deepEqual(db.list(),[session]);
  assert.equal(db.values().settings,undefined);
  assert.match(db.values()._migrationWarning,/3 条/);
  assert.throws(()=>db.save({key:'settings',value:'{'}),{status:400});
  assert.equal(readFileSync(path,'utf8'),JSON.stringify(legacy));
});

test('append is transactional, retries are idempotent, stale edits and invalid requests do not alter data', t => {
  const { db } = profile(t);
  const write = {op:'append',session,base:null,batch:'batch1',events:[start,text('one')]};
  db.history(write);
  db.history(write);
  assert.throws(()=>db.history({...write,batch:'batch2'}), {status:409});
  assert.throws(()=>db.history({...write,events:[null]}), {status:400});
  assert.throws(()=>db.history({op:'load',id:'bad/../path'}), {status:400});
  assert.throws(()=>db.history({...write,base:'batch1',batch:'batch2',events:[text('bad'),{...text('two'),extra:1n}]}), TypeError);
  assert.deepEqual(db.history({op:'load',id:session.id}).events, write.events);
  db.history({op:'rename',id:session.id,title:'手动改名'});
  db.history({...write,base:'batch1',batch:'batch2',events:[text('two'),done]});
  assert.equal(db.list()[0].title, '手动改名');
  assert.equal(db.list()[0].titleLocked, true);
  assert.equal(db.history({op:'load',id:session.id}).events.length, 4);
  db.history({op:'clear'});
  assert.throws(()=>db.history({...write,base:'batch2',batch:'batch3'}), {status:409});
  assert.deepEqual(db.list(), []);
});

test('ACP emits only summary fields while the approved native write receives every byte', async t => {
  const editor = createEditorTool('http://127.0.0.1:43210');
  const raw = input('A'.repeat(2_261_656));
  let update, request, native;
  editor.begin(event => {
    native = event;
    editor.respond(event.id, undefined, {created:event.args.path});
    return true;
  }, false, 'write');
  const acp = {
    onUpdate(fn){update=fn;}, handleRequests(fn){request=fn;},
    async request(){return {sessionId:'sid'};}, async close(){},
    async requestUnbounded() {
      update({sessionUpdate:'tool_call',toolCallId:'1',rawInput:raw,title:'mcp.pmaster_note_editor.workspace_write',status:'in_progress'});
      const permission = await request('session/request_permission', {sessionId:'sid',toolCall:{toolCallId:'1'},
        _meta:{is_mcp_tool_approval:true},options:[{kind:'allow_once',optionId:'once'}]});
      assert.equal(permission.outcome.optionId, 'once');
      const result = await editor.rpc({jsonrpc:'2.0',id:'1',method:'tools/call',params:{name:'workspace_write',arguments:raw.arguments}});
      assert.equal(result.result.isError, undefined);
      update({sessionUpdate:'tool_call_update',toolCallId:'1',status:'completed'});
      return {stopReason:'end_turn'};
    }
  };
  const client = await AcpAgentSession.open(acp,{id:'codex'}, {cwd:'/tmp',brief:'test',editorMcp:editor.declaration,approveEditorTool:editor.mayApprove},
    {agentCapabilities:{mcpCapabilities:{http:true}}});
  t.after(()=>client.close());
  const entries=[];
  client.on(e=>entries.push(e));
  await client.prompt({text:'copy'});
  assert.equal(native.args.content.length,2_261_656);
  for(const event of entries.filter(e=>e.t==='tool')) {
    assert.equal(event.input.arguments.content, undefined);
    assert.equal(event.input.arguments.contentLength, 2_261_656);
    assert.equal(event.input.arguments.path,'d/a.log');
  }
  assert.equal(entries.filter(e=>e.t==='tool').length,2);
  assert.ok(JSON.stringify(entries).length<1500);
});

// The browser API is exercised against the actual SQLite handler. Intercept
// just the transport to control request order and dropped acknowledgements.
async function panel(t, store, intercept) {
  globalThis.window = {};
  globalThis.location = {origin:'http://localhost'};
  const original = globalThis.fetch;
  t.after(()=>{globalThis.fetch=original; delete globalThis.window; delete globalThis.location;});
  globalThis.fetch = async (url,opts) => {
    const data = opts.body && JSON.parse(opts.body);
    const route = () => {
      if (url.pathname==='/api/storage') {
        if (!data) return store.values();
        store.save(data);
        return null;
      }
      assert.equal(url.pathname, '/api/history');
      return data ? store.history(data) : store.list();
    };
    const result = await (intercept ? intercept(data,route,opts) : route());
    return result instanceof Response ? result : Response.json(result);
  };
  const alerts = [];
  const { createStorage } = await import('../web/storage.ts');
  return {storage:await createStorage(msg=>alerts.push(msg)),alerts};
}

test('a stalled save keeps one POST per chat, batches deltas, allows parallel chats and paginates replay',async t=>{
  const {db}=profile(t);
  const hold = Promise.withResolvers();
  let posts=0, bytes=0, concurrent=0, peak=0, pages=0;
  const {storage}=await panel(t,db,async (data,run,opts)=>{
    if(data?.op==='load')pages++;
    if(data?.op==='append' && data.session.id===session.id) {
      peak=Math.max(peak,++concurrent);
      bytes+=Buffer.byteLength(opts.body);
      assert.ok(opts.body.length<300_000);
      assert.equal(opts.body.includes('AAAAA'),false);
      if(++posts===1)await hold.promise;
      concurrent--;
    }
    return run();
  });
  const large = input('A'.repeat(11_443_700));
  const promises = [storage.appendEvent(session,start)];
  await setImmediate();
  for (let i=0;i<900;i++){
    promises.push(storage.appendEvent(session,tool(i,large)));
    promises.push(storage.appendEvent(session,tool(i,null,'done')));
  }
  promises.push(storage.appendEvent(session,done));
  await storage.appendEvent({...session,id:'other',updatedAt:2},text('separate'));
  assert.equal(posts,1);
  assert.equal((await storage.sessions()).length,2);
  hold.resolve();
  await Promise.all(promises);
  assert.equal(peak,1);
  assert.ok(posts<=16);
  assert.ok(bytes<1_000_000);
  const loaded=await storage.loadEvents(session.id);
  assert.equal(loaded.length,902);
  assert.equal(pages,4);
  assert.ok(loaded.slice(1,-1).every(e=>e.status==='done' && e.input.arguments.contentLength===11_443_700));
  assert.deepEqual(await storage.loadEvents('other'),[text('separate')]);
  await storage.renameSession(session.id,'重命名');
  await storage.appendEvent(session,text('late'));
  assert.equal((await storage.sessions())[1].title,'重命名');
});

test('save failure is visible, pauses automatic requests and can be retried after a lost response', async t=>{
  const {db}=profile(t);
  let n=0;
  const {storage,alerts}=await panel(t,db,(data,run)=>{
    if(data?.op==='append') {
      n++;
      if(n===1) return Response.json({error:'请求内容过大。'},{status:413});
      if(n===2) {run();throw Error('connection dropped');}
    }
    return run();
  });
  await assert.rejects(storage.appendEvent(session,text('a')),/过大/);
  await assert.rejects(storage.appendEvent(session,text('b')),/过大/);
  assert.equal(n,1);
  assert.match(alerts.at(-1), /尚未保存/);
  await storage.retry();
  assert.match(alerts.at(-1), /connection dropped/);
  await storage.retry();
  assert.equal(alerts.at(-1),'');
  assert.deepEqual(await storage.loadEvents(session.id),[text('a'),text('b')]);
});

test('delete or clear during a slow write cannot resurrect the chat, settings survive', async t=>{
  const {db}=profile(t);
  let hold=Promise.withResolvers();
  const {storage}=await panel(t,db,async (data,run)=>{
    if(data?.op==='append') await hold.promise;
    return run();
  });
  await storage.save('settings',{theme:'dark'});
  for(const op of ['delete','clear']) {
    hold=Promise.withResolvers();
    const first=storage.appendEvent(session,start);
    await setImmediate();
    const last=storage.appendEvent(session,done);
    const removal=op==='delete'?storage.deleteSession(session.id):storage.clearHistory();
    hold.resolve();
    await Promise.all([first,last,removal]);
    assert.deepEqual(await storage.sessions(),[]);
  }
  assert.equal(db.value('settings'),'{"theme":"dark"}');
});

test('background tool callbacks share a write window, finishing a turn flushes it in order',async t=>{
  globalThis.document={hidden:true};
  t.after(()=>{delete globalThis.document;});
  const {db}=profile(t);
  let requests=0;
  const {storage}=await panel(t,db,(data,run)=>{
    if(data?.op==='append') requests++;
    return run();
  });
  await storage.appendEvent(session,start);
  const writes=[];
  for(let i=0;i<48;i++){
    writes.push(storage.appendEvent(session,tool(i,input('YQ=='),'done')));
    await setImmediate();
  }
  await storage.appendEvent(session,done);
  await Promise.all(writes);
  assert.ok(requests < 6);
  const events=await storage.loadEvents(session.id);
  assert.equal(events.length,50);
  assert.deepEqual(events.at(-1),done);
  assert.ok(events.slice(1,-1).every((e,i)=>e.id==='step-'+i && e.input.arguments.bytes===1));
});

test('a stale load never replaces a newer writer or revives deleted events',async t=>{
  const {db}=profile(t);
  const request=Promise.withResolvers();
  let paused=true;
  const {storage}=await panel(t,db,async (data,run)=>{
    const result=run();
    if(paused && data?.op==='load') await request.promise;
    return result;
  });
  await storage.appendEvent(session,start);
  const stale=storage.loadEvents(session.id);
  await setImmediate();
  await storage.appendEvent(session,text('during load'));
  request.resolve();
  await assert.rejects(stale,/变更/);
  paused=false;
  await storage.appendEvent(session,done);
  assert.deepEqual(await storage.loadEvents(session.id),[start,text('during load'),done]);
});

test('resuming a conversation after a crash never leaves the previous tool running',()=>{
  const state=replay([start,tool(1),{t:'turn_start',turn:'b'},{...done,turn:'b'}]);
  assert.equal(state.running,null);
  assert.equal(state.messages[0].stop,'cancelled');
  assert.equal(state.messages[0].blocks[0].status,'failed');
  assert.equal(state.messages[1].stop,'end_turn');
});

test('an uninterrupted response flushes on a fixed timer or size without losing or reordering deltas',t=>{
  const initial=env.win, scheduled=new Map(), written=[];
  let count=0;
  env.win={
    setTimeout(fn){scheduled.set(++count,fn);return count;},
    clearTimeout(id){scheduled.delete(id);},
  };
  t.after(()=>{env.win=initial;});
  const saver=new Persister(e=>written.push(e));
  for(let i=0;i<200;i++)saver.push(text('a'));
  assert.equal(count,1);
  scheduled.get(1)();
  saver.push(text('b'.repeat(32_000)));
  saver.push(text('c'));
  saver.push(done);
  saver.push(text('discarded'));
  saver.drop();
  assert.equal(scheduled.size,0);
  assert.deepEqual(written,[text('a'.repeat(200)),text('b'.repeat(32_000)),text('c'),done]);
});

test('stringified MCP arguments and read results cannot leak document bodies into tool history',()=>{
  const raw=input('SGVsbG8=');
  const step=historyEvent(tool(1,{...raw,arguments:JSON.stringify(raw.arguments)}));
  assert.equal(step.input.arguments.bytes,5);
  assert.equal(step.input.arguments.content,undefined);
  assert.deepEqual(historyEvent(step),step);
  for(const name of ['workspace_read','get_active_document','get_selection','list_selections']){
    const read={...tool(1),title:'mcp.pmaster_note_editor.'+name,output:'private document body'};
    assert.equal(historyEvent(read).output,undefined);
    assert.equal(historyEvent({...read,status:'failed',output:'read error'}).output,'read error');
  }
});
