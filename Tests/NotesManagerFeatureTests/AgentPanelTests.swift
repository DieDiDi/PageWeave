import AppKit
import SwiftUI
import Testing
import WebKit
@testable import NotesManagerFeature

@Suite @MainActor struct AgentPanelTests {
    @Test func resizeAgentAcrossFormerLimits() async throws {
        _ = NSApplication.shared
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent()
        let agent = try NotesPlugin.read(directory: root.appendingPathComponent("Plugins/NotesAgent"))
        let controller = NotesPluginPanelController()
        let host = NSHostingView(rootView: HSplitView {
            NotesPluginPanel(plugin: agent, controller: controller, onClose: {}, onReload: {})
            Color.clear.frame(minWidth: 0, maxWidth: .infinity).clipped().layoutPriority(1)
        })
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 600),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = host
        panel.orderBack(nil)
        defer { panel.orderOut(nil) }
        func splitView(_ view: NSView) -> NSSplitView? {
            if let split = view as? NSSplitView { return split }
            for child in view.subviews {
                if let split = splitView(child) { return split }
            }
            return nil
        }
        host.layoutSubtreeIfNeeded()
        let split = try #require(splitView(host))
        let left = try #require(split.arrangedSubviews.first)
        func expectWidth(_ expected: CGFloat) async throws {
            for _ in 0..<100 {
                try await Task.sleep(for: .milliseconds(10))
                host.layoutSubtreeIfNeeded()
                if abs(left.frame.width - expected) < 2 { break }
            }
            #expect(abs(left.frame.width - expected) < 2)
        }
        try await expectWidth(agent.preferredWidth)
        for position: CGFloat in [1100, 140, 850] {
            split.setPosition(position, ofDividerAt: 0)
            try await expectWidth(position)
        }
    }

    @Test func parallelConversationsAndQueuedQuestions() async throws {
        _ = NSApplication.shared
        let manager = FileManager.default
        let dir = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: dir) }
        let project = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["node", project.appendingPathComponent("Plugins/NotesAgent/test/panel-runtime.mjs").path, dir.path]
        try process.run()
        defer { if process.isRunning { process.terminate() } }
        let ready = dir.appendingPathComponent("url")
        for _ in 0..<150 where process.isRunning && !manager.fileExists(atPath: ready.path) {
            try await Task.sleep(for: .milliseconds(30))
        }
        let url = try #require(URL(string: try String(contentsOf: ready, encoding: .utf8)))
        let config = WKWebViewConfiguration()
        config.preferences.inactiveSchedulingPolicy = .none
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addUserScript(WKUserScript(source: """
          Object.defineProperty(document,'visibilityState',{get:()=>'visible'});
          window.errors = [];
          window.addEventListener("error", e => errors.push(e.message));
          window.addEventListener("unhandledrejection", e => errors.push(String(e.reason)));
          const docs = ["A.md","B.html"].map((title,i)=>({title,id:String(i),text:"hello_"+title[0],selection:"part_"+title[0]}));
          window.sidebar = [];
          const side = ["C.md","D.html"].map((title,i)=>({title,id:String(i+2),text:"hello_"+title[0]}));
          window.current = 0;
          window.calls = [];
          Object.defineProperty(window, "webkit", {value:{messageHandlers:{notesPlugin:{async postMessage({method,params}){
            const workspace = {id:"W",name:"fixture",path:"/fixture",roots:[
              {key:"ws-A",name:"A",path:"/fixture/A"},{key:"ws-B",name:"B",path:"/fixture/B"}]};
            if(method==="getWorkspace") return {workspace,sidebar};
            if(method==="getActiveDocument") return {workspace,sidebar,document:sidebar.length?null:docs[current]};
            if(method==="getOpenDocuments") return {documents:params.ids.length?[...docs,...side].filter(d=>params.ids.includes(d.id)):docs};
            if(method==="workspaceRequest") { if(params.args.workspace!=="ws-B")throw Error("workspace key"); calls.push(params.args.path); return {created:params.args.path}; }
            throw Error(method);
          }}}}});
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let view = WKWebView(frame: NSRect(x: 0,y: 0,width: 400,height: 750), configuration: config)
        let panel = NSPanel(contentRect: view.frame, styleMask: [.borderless,.nonactivatingPanel], backing: .buffered, defer: false)
        panel.contentView = view
        panel.center()
        panel.orderBack(nil)
        defer { panel.orderOut(nil); view.stopLoading() }
        view.load(URLRequest(url: url))
        for _ in 0..<160 {
            if (try? await view.evaluateJavaScript("!!document.querySelector('#agent-panel')?.shadowRoot?.querySelector('.cin')")) as? Bool == true { break }
            try await Task.sleep(for: .milliseconds(40))
        }
        let result = try await view.callAsyncJavaScript("""
          const root = document.querySelector('#agent-panel')?.shadowRoot;
          if (!root) return "not mounted: "+document.body.innerText + window.errors;
          const $ = s=>root.querySelector(s), all = s=>[...root.querySelectorAll(s)];
          const until = async (fn,name) => {
            for(let end=Date.now()+6500;Date.now()<end;){ if(fn())return; await new Promise(ok=>setTimeout(ok,40)); }
            throw Error(name);
          };
          const type = text => { $('.cin').value=text; $('.cin').dispatchEvent(new Event('input')); };
          const send = text => { type(text); $('.cin').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); };
          const reply = text=>$('.feed').textContent.includes(text);
          try {
            await until(()=>$('.cselection')?.textContent.includes("part_A"),"first selection");
            window.current=1; window.dispatchEvent(new Event("pmaster-note-context-change"));
            await until(()=>all('.cselection').length===2,"second selection");
            document.querySelector('#add-tabs').click();
            await until(()=>document.querySelector('#tab-picker').open,"picker");
            document.querySelectorAll('#tab-options input').forEach(box=>box.click());
            document.querySelector('#tab-picker [value=attach]').click();
            await until(()=>all('.cselection').length===4,"tab references");
            all('.cselection button').at(-1).click();
            if(all('.cselection').length!==3) throw Error("remove reference");
            window.dispatchEvent(new CustomEvent("pageweave-reference-tab",{detail:"1"}));
            await until(()=>all('.cselection').length===4,"shortcut reference");
            if(document.querySelector("#workspace-name") || $('.cscope__target').textContent.includes("目录")) throw Error("workspace UI");
            send("first"); send("next"); send("discard");
            await until(()=>all('.followup').length===2,"queue");
            all('.followup button')[1].click();
            type('draft A');
            $('.hd button:nth-child(2)').click();
            if($('.cin').value || all('.cselection').length!==1) throw Error('leaked draft/references');
            send("other");
            await until(()=>reply("working..."),"active turn");
            send("red"); send("blue");
            await until(()=>reply("red+blue") && all(".ubub__steered").length===2,"live followups");
            await until(()=>reply('reply-2-1-writable-solo'),"other reply");
            window.sidebar=side.map(({id,title})=>({id,title})); window.dispatchEvent(new Event("pmaster-note-context-change"));
            await until(()=>all('.cselection').length===2 && $('.cselection').textContent.includes('hello_C'),"side refs");
            if(!all('.cselection')[1].textContent.includes('D.html')) throw Error("side label");
            send("side");
            await until(()=>reply("two-unopened") && reply("reply-2-2-writable-solo"),"side context");
            $('.cselection button').click();
            if(all('.cselection').length!==1) throw Error("remove side reference");
            window.sidebar=[]; window.dispatchEvent(new Event("pmaster-note-context-change"));
            await until(()=>$('.cselection')?.textContent.includes("part_B"),"restore editor");

            all('.conversation__open')[0].click();
            if($('.cin').value!=='draft A') throw Error("lost draft");
            await until(()=>reply("reply-1-2-writable-refs"),"followup");
            if(reply("reply-2-1") || all('.followup').length) throw Error("mixed chats");
            const scope=$('.cscope__select');
            scope.value='ask'; scope.dispatchEvent(new Event('change'));
            send("readonly");
            await until(()=>reply('reply-1-3-readonly-refs'),"read only");
            return calls.sort().join(',');
          } catch(e) {return String(e)+" / "+errors.join(",")+" / "+root.textContent.slice(-620);}
        """, arguments: [:], in: nil, contentWorld: .page)
        #expect(result as? String == "tmp/1-1.txt,tmp/1-2.txt,tmp/2-1.txt,tmp/2-2.txt")
        for width: CGFloat in [1150, 165, 900] {
            panel.setContentSize(NSSize(width: width, height: 750))
            let actual = try await view.callAsyncJavaScript("""
                const root = document.querySelector('#agent-panel').shadowRoot;
                for (let i = 0; i < 50 && Math.abs(innerWidth - target) > 1; i++)
                  await new Promise(resolve => setTimeout(resolve, 20));
                return [document.querySelector('.workspace'), root.querySelector('.feed__inner'),
                        root.querySelector('.dock'), root.querySelector('.md-table table')]
                  .map(el => el?.getBoundingClientRect().width ?? 0);
            """, arguments: ["target": Double(width)], in: nil, contentWorld: .page)
            let measured = try #require(actual as? [Double])
            #expect(measured.prefix(3).allSatisfy { abs($0 - width) < 24 })
            if width > 640 { #expect(measured[3] > width - 80 && measured[3] <= width) }
        }
    }
}
