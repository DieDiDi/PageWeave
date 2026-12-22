// Loopback fixture for the native WebKit panel. No CLI, external API or real workspace.
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const resources = process.env.PAGEWEAVE_TEST_RESOURCES;
const { startNotesAgent } = await import(resources ?
  pathToFileURL(join(resources, 'Plugins/NotesAgent/server.mjs')).href : '../server.mjs');
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
const [dataDir] = process.argv.slice(2);
let serial = 0;
const app = await startNotesAgent({ dataDir, port: 0, editorTools: true, runtime: {
  workspace: dataDir,
  async detect() { return [{ id:'codex', label:'Codex', available:true }]; },
  async start(opts) {
    let emit, round = 0;
    const id = ++serial;
    const done = Promise.withResolvers();
    let additions = [];
    return {
      sessionId: 'test-' + id, backend: 'codex', supportsImages:false, supportsEditorEdits:true,
      supportsSteering: id === 2,
      async steer({text}) {
        additions.push(text.split("\n").at(-1));
        if (additions.length === 2) done.resolve();
        return true;
      },
      canCompact: false, models:()=>[], modes:()=>[], efforts:()=>[], defaultModel:()=>undefined,
      currentModel:()=>undefined, currentMode:()=>undefined, currentEffort:()=>undefined,
      on(cb) { emit=cb; return () => { emit=()=>{}; }; },
      async prompt({text}) {
        const turn = id+'-'+(++round);
        emit({t:'turn_start',turn});
        const call = async (name, args) => {
          const {url, headers} = opts.editorMcp;
          const response = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json',
            ...Object.fromEntries(headers.map(h=>[h.name,h.value]))},
            body: JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
          const {result} = await response.json();
          if (result.isError) throw Error(result.content[0].text);
          return JSON.parse(result.content[0].text);
        };
        const noTabs = text.match(/no-tabs:(ws-[a-f0-9]+)$/);
        if (noTabs) {
          const workspace = noTabs[1];
          if ((await call('list_open_tabs', {})).entries.length) throw Error("unexpected tabs");
          for (const path of ['README.md', 'EEG 报告.html']) {
            const file = {workspace, path};
            const {version} = await call('workspace_read', file);
            await call('workspace_edit', {...file, version, oldText:'正文',newText:'后台改写'});
            const readback = await call('workspace_read', file);
            if (!readback.content.includes('后台改写') || readback.version === version) throw Error("missing edit");
          }
          if ((await call('list_open_tabs', {})).entries.length) throw Error("opened a tab");
          emit({t:'text',turn,delta:'no-tabs-done'});
          emit({t:'turn_end',turn,stop:'end_turn'});
          return;
        }
        const background = text.match(/edit-original-([AB])$/);
        if (background) {
          const name = background[1];
          if (!text.includes("replace_range") || !text.includes(name+".html")) throw Error("missing original document");
          await writeFile(join(dataDir, "captured-"+name), "");
          for (let i=0; i<250 && !existsSync(join(dataDir, "finish-edits")); i++) await wait(40);
          if (!existsSync(join(dataDir, "finish-edits"))) throw Error("missing test signal");
          await call('replace_range', {text:'来自对话'+name});
          emit({t:'text',turn,delta:'edited-'+name});
          emit({t:'turn_end',turn,stop:'end_turn'});
          return;
        }
        if (text.endsWith("sidebar-smoke") || text.endsWith("sidebar-undo")) {
          if (!text.includes("workspace_categories") || !text.includes("workspace_sidebar")) throw Error("missing sidebar instructions");
          if (text.endsWith("sidebar-undo")) {
            const history = await call("sidebar_history", {});
            const turnID = history.turns[0].turnID;
            const changes = await call("sidebar_history", {turnID});
            const undo = await call("sidebar_undo", {turnID});
            if (changes.totalEntries !== 3 || !undo.undone) throw Error("unexpected rollback");
            emit({t:"text",turn,delta:"undo-done"});
            emit({t:"turn_end",turn,stop:"end_turn"});
            return;
          }
          const tree = await call("workspace_categories", {name:"projects"});
          const source = tree.entries.find(e => e.type === "category");
          const workspace = Object.keys(tree.versions).find(key => key !== source.workspace);
          for (const name of ["workspace_compare","workspace_copy","workspace_links","sidebar_history","sidebar_undo",
            "get_selection","list_selections","document_outline","get_active_document","list_open_tabs","reveal_range","set_selection"]) {
            if (!text.includes(name)) throw Error("missing " + name + " instructions");
          }
          const duplicate = await call("workspace_compare", {filter:"duplicates"});
          const file = {workspace:source.workspace, path:"README.md"};
          const links = await call("workspace_links", file);
          const outline = await call("document_outline", file);
          const copy = await call("workspace_copy", {workspace:source.workspace, destinationWorkspace:workspace,
            paths:["README.md","assets/附件.bin"], includeAttachments:true});
          if (duplicate.duplicateGroups !== 1 || links.missing !== 0 || !outline.revision || copy.reused !== 1 || copy.copied !== 1)
            throw Error("unexpected batch result");
          const tabs = await call("list_open_tabs", {});
          const active = await call("get_active_document", {});
          const visible = await call("reveal_range", {text:"Projects"});
          const selected = await call("set_selection", {text:"正文"});
          const live = await call("get_selection", {});
          const refs = await call("list_selections", {});
          if (!tabs.entries.some(e=>e.tabID===active.tabID && e.active) || !visible.revealed || visible.selected ||
              !selected.selected || live.text!=="正文" || refs.entries[0]?.text!==live.text) throw Error("editor location mismatch");
          const refreshed = await call("workspace_categories", {workspace});
          const created = await call("workspace_sidebar", {
            workspace, version:refreshed.versions[workspace], operation:"create", name:source.categoryPath[0], targetID:"root"
          });
          const paths = tree.entries.filter(e => e.type === "file").map(e=>e.path);
          const result = await call("workspace_sidebar", {
            workspace, version:created.version, operation:"assign", paths, targetID:created.categoryID
          });
          const after = await call("workspace_categories", {workspace, categoryID:created.categoryID});
          if (result.moved !== 2 || after.entries.length !== 3) throw Error("unexpected sidebar state");
          const history = await call("sidebar_history", {});
          const latest = history.turns[0];
          if (!created.turnID || created.turnID !== result.turnID || latest.turnID !== result.turnID ||
              latest.operations.create !== 1 || latest.operations.assign !== 1 || latest.undone) throw Error("missing shared turn");
          emit({t:"text",turn,delta:"sidebar-done"});
          emit({t:"turn_end",turn,stop:"end_turn"});
          return;
        }
        if (text.endsWith("other")) {
          emit({t:"text",turn,delta:"working..."});
          await Promise.race([done.promise, wait(3500)]);
          emit({t:"text",turn,delta:additions.join("+")});
        }
        if (text.endsWith("first")) await wait(1300);
        if (!text.includes("ws-A") || !text.includes("ws-B")) throw new Error("missing active roots");
        const {url, headers} = opts.editorMcp;
        const response = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json',
          ...Object.fromEntries(headers.map(h=>[h.name,h.value]))},
          body: JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call',params:{name:'workspace_write',arguments:{workspace:'ws-B',path:'tmp/'+turn+'.txt',content:'ok'}}})});
        const {result} = await response.json();
        if (text.endsWith("side") && text.includes("hello_C") && text.includes("hello_D") &&
            !text.includes("hello_B") && !text.includes("part_B")) emit({t:"text",turn,delta:"two-unopened"});
        const refs = text.includes("hello_A") && text.includes("hello_B");
        emit({t:'text', turn, delta:'reply-'+turn+'-'+(result?.isError?'readonly':'writable')+'-'+(refs?'refs':'solo')});
        if (text.endsWith('readonly')) emit({t:'text', turn, delta:'\n\n| 模型 | 特征提取 | 融合方式 |\n|---|---|---|\n| A | Self-Attention | '+ 'Cross-Attention '.repeat(14)+'|\n'});
        emit({t:'turn_end',turn,stop:'end_turn'});
      },
      async cancel(){}, async close(){},
    };
  }
}});
await writeFile(dataDir+'/url',app.url);
