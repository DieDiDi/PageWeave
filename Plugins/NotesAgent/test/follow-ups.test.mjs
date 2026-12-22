import { AcpAgentSession } from '../vendor/zotero-agent/src/agent/session.ts';
import { BACKENDS } from '../vendor/zotero-agent/src/agent/backends.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Chat } from '../vendor/zotero-agent/src/ui/chat.ts';
import { ChipState } from '../vendor/zotero-agent/src/ui/context.ts';
import { env } from '../vendor/zotero-agent/src/ui/dom.ts';
import { withDefaults } from '../vendor/zotero-agent/src/zotero/defaults.ts';

env.win = globalThis;

test('a saved selection stays labelled and removable, and never becomes the live range', () => {
  const selection = id => ({id:'selection:'+id, kind:'selection', label:id+' · 选区', text:id, editableSelection:true});
  let live = selection('first.md');
  const state = new ChipState({currentContext:()=>[live]});
  const follow = (documentID, workspaceID='A') => {
    live = selection(documentID);
    state.follow({documentID,workspaceID});
    return state.current();
  };
  follow('first.md');
  const both = follow('second.html');
  assert.equal(both.length,2);
  const old = both.find(c=>!c.auto);
  assert.equal(old.label,'first.md · 选区');
  assert.equal(old.editableSelection,false);
  state.clearAdded();
  assert.equal(state.current().length,2);
  state.remove(old);
  assert.equal(state.current().length,1);
  state.remove(state.current()[0]);
  assert.equal(follow('third.md').length,1);
  assert.equal(follow('fourth.md','B').length,1);
});

test('a follow-up uses its own references, never the new active range or another workspace', async () => {
  let documentID = 'a', workspaceID = 'one';
  const questions = [], edits = [], paused = Promise.withResolvers();
  const session = {
    backend:'codex', sessionId:'one', supportsEditorEdits:true, on:()=>()=>{}, close:async()=>{},
    async prompt(input) { questions.push(input); if(questions.length === 1) await paused.promise; }
  };
  const host = {
    getSettings:()=>withDefaults({backend:'codex'}), paperTitle:()=>null, appendEvent:async()=>{},
    editorContext:()=>({documentID,workspaceID,hasWorkspace:true,hasDocument:true,canEditDocument:true}),
    captureWorkspace:async readOnly=>({id:workspaceID,name:workspaceID,access:readOnly?'read':'write'}),
    captureEditorEdit:async()=>{edits.push(documentID);return {scope:'document',text:documentID};},
    paperContext:async()=>[],describeContext:chips=>({text:chips.map(c=>c.text).join(' '),images:[]}),
    prepareSession:async()=>({cwd:'/fixture',brief:'',env:{}}),runtime:{start:async()=>session}
  };
  const chat = new Chat({host,onChange(){},blockReason:()=>null,turnEnded(){},setupFailed(){},sessionChanged(){},
    shownChanged(){},expand:async text=>text});
  const first = chat.send('first',[],'auto');
  await setImmediate();
  assert.equal(questions.length,1);
  const ref = {id:'selection:a',kind:'selection',ref:{},label:'a',text:'old excerpt'};
  await chat.send('second',[ref],'auto');
  ref.text = 'changed later';
  documentID='b';
  const second = Promise.withResolvers();
  session.prompt = async input=>{questions.push(input); await second.promise;};
  paused.resolve();
  await first;
  await setImmediate();
  assert.equal(questions.length,2);
  assert.match(questions[1].text,/old excerpt/);
  assert.equal(questions[1].workspace.access,'write');
  assert.equal(questions[1].editorEdit,undefined);
  assert.deepEqual(edits,['a']);
  await chat.send('do not redirect',[],'auto');
  workspaceID='two';
  second.resolve();
  await setImmediate();
  assert.equal(questions.length,2);
  assert.equal(chat.busy,false);
  assert.equal(chat.queued.length,0);
  await chat.dispose();
});

test('Codex steering targets the running session and never starts an unowned turn', async () => {
  const running = Promise.withResolvers(), calls = [];
  let outcome = 'injected';
  const client = {
    initialize: async () => ({ protocolVersion: 1, _meta: {steering:{supported:true}} }),
    onUpdate(){}, handleRequests(){}, close:async()=>{},
    requestUnbounded: async (method) => { assert.equal(method, 'session/prompt'); return running.promise; },
    async request(method, params) {
      if (method === 'session/new') return {sessionId:'alpha'};
      calls.push({method,params});
      return {outcome};
    },
  };
  const session = await AcpAgentSession.open(client, BACKENDS.codex, {backend:'codex',cwd:'/fixture',brief:''});
  assert.equal(session.supportsSteering,true);
  assert.equal(await session.steer({text:'idle'}),false);
  const turn = session.prompt({text:'make a table'});
  assert.equal(await session.steer({text:'color each row'}),true);
  assert.deepEqual(calls,[{method:'_session/steering',params:{sessionId:'alpha',
    prompt:[{type:'text',text:'color each row'}],_meta:{steering:{idleBehavior:'promptRequired'}}}}]);
  outcome = 'promptRequired';
  assert.equal(await session.steer({text:'late'}),false);
  outcome = 'unexpected';
  await assert.rejects(session.steer({text:'uncertain'}));
  running.resolve({stopReason:'end_turn'});
  await turn;
  assert.equal(await session.steer({text:'finished'}),false);
  assert.equal(calls.length,3);
  await session.close();
});

for (const outcome of ['injected','promptRequired','lost']) {
  test('turn ends before steering acknowledgement: '+outcome, async () => {
    const turn = Promise.withResolvers(), ack = Promise.withResolvers();
    let emit;
    const prompts = [], additions = [];
    const session = {
      backend:'codex',sessionId:'alpha',supportsSteering:true,on:cb=>{emit=cb;return ()=>{};},close:async()=>{},
      async prompt(input) {
        prompts.push(input.text);
        const id=String(prompts.length);
        emit({t:'turn_start',turn:id});
        if (id==='1') await turn.promise;
        emit({t:'turn_end',turn:id,stop:'end_turn'});
      },
      async steer(input) { additions.push(input.text);return ack.promise; },
    };
    const host = {
      getSettings:()=>withDefaults({backend:'codex'}),paperTitle:()=>null,appendEvent:async()=>{},
      paperContext:async()=>[],describeContext:()=>({text:'',images:[]}),
      prepareSession:async()=>({cwd:'/fixture',brief:'',env:{}}),runtime:{start:async()=>session},
    };
    const chat = new Chat({host,onChange(){},blockReason:()=>null,turnEnded(){},setupFailed(){},sessionChanged(){},
      shownChanged(){},expand:async text=>text});
    const first = chat.send('first',[]);
    await chat.send('follow',[]);
    await setImmediate();
    assert.equal(additions.length,1);
    turn.resolve();
    await first;
    assert.equal(chat.busy,true);
    assert.deepEqual(prompts,['first']);
    if(outcome==='lost') ack.reject(new Error('disconnected'));
    else ack.resolve(outcome==='injected');
    await setImmediate();
    assert.deepEqual(prompts,outcome==='promptRequired'?['first','follow']:['first']);
    assert.equal(chat.busy,false);
    assert.equal(chat.queued.length,0);
    assert.equal(chat.tr.messages.filter(m=>m.role==='user' && m.text==='follow').length,outcome==='lost'?0:1);
    if(outcome==='lost') assert.ok(chat.tr.messages.some(m=>m.role==='notice' && m.message.includes('follow')));
    await chat.dispose();
  });
}

test('two simultaneous conversations and a queued selection finish on their original documents', async () => {
  let focused = 'A', serial = 0;
  const prompts = [], writes = [], released = [], holds = [Promise.withResolvers(), Promise.withResolvers()];
  const live = () => ({ id:'selection:'+focused, kind:'selection', auto:true, editableSelection:true, label:focused,
    text:'repeated', selectionRevision:focused+'-range', ref:{} });
  const host = {
    getSettings:()=>withDefaults({backend:'codex'}), paperTitle:()=>null, appendEvent:async()=>{},
    editorContext:()=>({documentID:focused, workspaceID:'root', hasWorkspace:true, hasDocument:true, canEditDocument:true,
      documentRevision:focused+'-v1', selection:live()}),
    captureWorkspace:async readOnly=>({id:'root',name:'Library',access:readOnly?'read':'write'}),
    captureEditorEdit:async(scope)=>{
      const title = focused, id = ++serial;
      return { scope, title, text:'repeated', replace:async text=>{writes.push([id,title,text])},
        release:async()=>{released.push(id)} };
    },
    paperContext:async()=>[],describeContext:()=>({text:'',images:[]}),
    prepareSession:async()=>({cwd:'/fixture',brief:'',env:{}}),
    runtime:{start:async()=>({backend:'codex',sessionId:'test',supportsEditorEdits:true,on:()=>()=>{},close:async()=>{},
      async prompt(input) {
        const n = prompts.push(input) - 1;
        if (holds[n]) await holds[n].promise;
        await input.editorEdit.replace('change-'+n);
      }})}
  };
  const makeChat = () => new Chat({host,onChange(){},blockReason:()=>null,turnEnded(){},setupFailed(){},sessionChanged(){},
    shownChanged(){},expand:async text=>text});
  const first = makeChat(), second = makeChat();
  const changeA = first.send('改 A',[live()],'auto');
  await setImmediate();
  focused = 'B';
  const changeB = second.send('改 B',[live()],'auto');
  await setImmediate();
  focused = 'C';
  await first.send('改 C',[live()],'auto');
  focused = 'D';
  await first.send('取消这一项',[live()],'auto');
  first.removeQueued(1);
  focused = 'E';
  holds[1].resolve();
  await changeB;
  holds[0].resolve();
  await changeA;
  await setImmediate();
  assert.deepEqual(prompts.map(p=>p.editorEdit.title),['A','B','C']);
  assert.deepEqual(writes, [[2,'B','change-1'],[1,'A','change-0'],[3,'C','change-2']]);
  assert.deepEqual(released.sort(), [1,2,3,4]);
  assert.equal(focused,'E');
  await Promise.all([first.dispose(),second.dispose()]);
});
