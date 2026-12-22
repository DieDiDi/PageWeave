import AppKit
import SwiftUI
import Testing
import WebKit
@testable import NotesManagerFeature
@testable import NotesContentFeature

@MainActor final class SidebarFixture {
    let base = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
    let group: WorkspaceGroup
    let a: URL
    let b: URL
    var left: String { WorkspaceGroup.key(a) }
    var right: String { WorkspaceGroup.key(b) }
    let defaults: UserDefaults
    let editor = PageWorkspace(editorURL: ProcessInfo.processInfo.environment["PAGEWEAVE_TEST_RESOURCES"].map {
        URL(fileURLWithPath:$0).appendingPathComponent("HTMLEditor/editor.html")
    } ?? URL(fileURLWithPath:#filePath).deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("HTMLEditor/dist/editor.html"))
    var turn = UUID()
    let names = ["README.md", "EEG 报告.html", "图.drawio"]
    init() throws {
        defaults = try #require(UserDefaults(suiteName: base.lastPathComponent))
        group = WorkspaceGroup(defaults: defaults, dataURL: base.appendingPathComponent("legacy.json"))
        a = base.appendingPathComponent("MdAI3", isDirectory: true)
        b = base.appendingPathComponent("Md2", isDirectory: true)
        for root in [a,b] {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            for name in names { try Data("Projects 正文不会决定分类".utf8).write(to: root.appendingPathComponent(name)) }
        }
    }
    func start() async throws {
        await group.load()
        try await group.add(a)
        try await group.add(b)
    }
    func cleanup() {
        defaults.removePersistentDomain(forName: base.lastPathComponent)
        try? FileManager.default.removeItem(at: base)
    }
    func invoke(_ name: String, _ args: [String: Any], grant: String? = nil) async throws -> [String: Any] {
        let request = try NotesPluginRequest(["method": "workspaceRequest", "params": [
            "name": "workspace_" + name, "args": args, "id": grant ?? group.generation,"turnID":turn.uuidString]])
        guard case let .workspaceRequest(id, call) = request else { throw CancellationError() }
        #expect(call.mutatingFile == (name == "sidebar"))
        let result = try await call.perform(id: id, group: group, editor: editor)
        #expect(JSONSerialization.isValidJSONObject(result))
        return result
    }
    func sidebar(_ key: String, _ operation: String, _ args: [String: Any], version: String? = nil) async throws -> [String: Any] {
        let library = try #require(group.members.first { $0.workspace.map(WorkspaceGroup.key) == key })
        let params: [String: Any] = ["workspace": key, "version": version ?? WorkspaceCategoryTree.version(of: library), "operation": operation]
        return try await invoke("sidebar", params.merging(args) { _, new in new })
    }
    func create(_ key: String, name: String, parent: String = "root") async throws -> String {
        let result = try await sidebar(key, "create", ["name":name, "targetID":parent])
        return try #require(result["categoryID"] as? String)
    }
}

@Suite @MainActor struct WorkspaceSidebarTests {
    @Test func categorySourcesAndBatchAssignment() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try await f.start()
        let left = f.left, right = f.right
        let source = f.group.members[0], target = f.group.members[1]
        let projects = try await f.create(left, name: "Projects")
        let nested = try await f.create(left, name: "EEG", parent: projects)
        _ = try await f.sidebar(left, "assign", ["paths": Array(f.names.prefix(2)), "targetID":nested])
        _ = try await f.create(left, name: "空分类", parent: projects)
        let other = try await f.create(right, name: "Projects")
        let list = try await f.invoke("categories", ["name":"projects"])
        let versions = try #require(list["versions"] as? [String: String])
        #expect(list["matchedCategories"] as? Int == 2)
        let rows = try #require(list["entries"] as? [[String: Any]])
        #expect(rows.count == 6)
        #expect(Set(rows.compactMap { $0["path"] as? String }) == Set(f.names.prefix(2)))
        #expect(rows.filter { $0["path"] != nil }.allSatisfy { $0["categoryPath"] as? [String] == ["Projects", "EEG"] })
        #expect(rows.contains { $0["categoryPath"] as? [String] == ["Projects", "空分类"] })
        let compact = try await f.invoke("categories", ["workspace":left,"categoryID":projects, "includeFiles":false])
        #expect(compact["totalEntries"] as? Int == 3)
        let shallow = try await f.invoke("categories", ["workspace":left,"categoryID":projects, "recursive":false])
        #expect(shallow["totalEntries"] as? Int == 1)
        let filtered = try await f.invoke("search", ["query":"正文"])
        let hits = try #require(filtered["entries"] as? [[String: Any]])
        #expect(hits.filter { $0["categoryID"] as? String == nested }.count == 2)
        #expect(hits.filter { $0["categoryPath"] as? [String] == [] }.count == 4)
        // The model can recreate the destination hierarchy solely with ordinary MCP calls.
        let dest = try await f.sidebar(right, "create", ["name":"EEG", "targetID":other], version:versions[right])
        let destID = try #require(dest["categoryID"] as? String)
        let destination = try #require(UUID(uuidString: destID))
        let assign: [String: Any] = ["paths":rows.compactMap { $0["path"] as? String }, "targetID":destID]
        await #expect(throws: (any Error).self) { _ = try await f.sidebar(right,"assign",assign,version:versions[right]) }
        await #expect(throws: (any Error).self) { _ = try await f.sidebar(right,"assign",assign,version:versions[left]) }
        await #expect(throws: (any Error).self) {
            _ = try await f.sidebar(right,"assign",["paths":[f.names[0],"missing.md"],"targetID":destID])
        }
        #expect(target.files.allSatisfy { $0.categoryID == nil })
        let result = try await f.sidebar(right,"assign",assign,version:try #require(dest["version"] as? String))
        #expect(result["moved"] as? Int == 2)
        #expect(target.sidebarFileChildren[destination]?.count == 2)
        #expect(source.sidebarFileChildren[UUID(uuidString:nested)]?.count == 2)
        #expect(f.group.active === target)
        let again = try await f.sidebar(right,"assign",assign)
        #expect(again["alreadyAssigned"] as? Int == 2)
        let reopened = NotesLibrary(fileURL: f.base.appendingPathComponent("check.json"))
        await reopened.openWorkspace(f.b)
        #expect(reopened.sidebarFileChildren[destination]?.count == 2)
        #expect(reopened.categoriesByID[destination]?.parentID == UUID(uuidString:other))
        for dir in [f.a,f.b] {
            let files = try FileManager.default.contentsOfDirectory(atPath: dir.path)
            #expect(Set(files) == Set(f.names + [".mdai"]))
            for name in f.names {
                #expect(try String(contentsOf:dir.appendingPathComponent(name),encoding:.utf8) == "Projects 正文不会决定分类")
            }
        }
    }

    @Test func sidebarLifecycleAndBoundaries() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try await f.start()
        let key = f.right, library = f.group.members[1]
        let one = try await f.create(key, name:"第一")
        let two = try await f.create(key, name:"第二")
        let child = try await f.create(key, name:"实验", parent:one)
        await #expect(throws: (any Error).self) { _ = try await f.create(key,name:"实验",parent:one) }
        await #expect(throws: (any Error).self) { _ = try await f.sidebar(key,"move",["categoryID":one,"targetID":child]) }
        _ = try await f.sidebar(key, "update", ["categoryID":child,"name":"实验室","icon":"star","colorHex":"#00AAFF"])
        _ = try await f.sidebar(key, "reorder", ["categoryID":two,"beforeID":one])
        #expect(library.sidebarCategoryChildren[nil]?.first?.uuidString == two)
        _ = try await f.sidebar(key, "move", ["categoryID":child,"targetID":two])
        let childID = try #require(UUID(uuidString:child))
        let updated = try #require(library.categoriesByID[childID])
        #expect(updated.name == "实验室" && updated.parentID?.uuidString == two && updated.colorHex == "#00AAFF" && updated.icon == "star")
        _ = try await f.sidebar(key, "assign", ["paths":[f.names[2]],"targetID":child])
        let shortcut = try await f.sidebar(key, "add_shortcut", ["sourceWorkspace":f.left,"path":f.names[0],"targetID":one])
        let item = try #require(shortcut["itemID"] as? String)
        let rows = try await f.invoke("categories", ["workspace":key, "name":"第一"])
        let entries = try #require(rows["entries"] as? [[String:Any]])
        #expect(entries.contains { $0["type"] as? String == "shortcut" && $0["name"] as? String == f.names[0] && $0["path"] == nil })
        #expect(!String(describing:rows).contains(f.a.path))
        _ = try await f.sidebar(key,"assign",["itemIDs":[item],"targetID":child])
        for path in ["../other.md", ".mdai/library.sqlite", "/etc/file.md", "linked.md"] {
            if path == "linked.md" {
                try FileManager.default.createSymbolicLink(at: f.a.appendingPathComponent(path), withDestinationURL: f.b.appendingPathComponent(f.names[0]))
            }
            await #expect(throws: (any Error).self) {
                _ = try await f.sidebar(key,"add_shortcut",["sourceWorkspace":f.left,"path":path,"targetID":two])
            }
        }
        await #expect(throws: (any Error).self) { _ = try await f.sidebar(key,"remove_shortcuts",["paths":[f.names[2]]]) }
        let removed = try await f.sidebar(key, "remove_category", ["categoryID":two])
        #expect(removed["removedCategories"] as? Int == 2 && removed["unassigned"] as? Int == 2)
        #expect(library.files.count == 4 && library.files.allSatisfy { $0.categoryID == nil })
        _ = try await f.sidebar(key,"remove_shortcuts",["itemIDs":[item]])
        #expect(library.files.count == 3)
        #expect(FileManager.default.fileExists(atPath:f.a.appendingPathComponent(f.names[0]).path))
        let grant = f.group.generation
        await f.group.remove(path:f.a.path)
        await #expect(throws: (any Error).self) {
            _ = try await f.invoke("sidebar",["operation":"remove_category","workspace":key,
                "categoryID":one,"version":WorkspaceCategoryTree.version(of:library)],grant:grant)
        }
        #expect(library.categories.count == 1)
    }
}

/// Keep the native tool dispatcher, real SQLite libraries, WebKit client, SSE and loopback MCP.
/// Only the model and the active editor context are simulated.
@MainActor private final class SidebarBridge: NSObject, WKScriptMessageHandlerWithReply {
    let fixture: SidebarFixture
    var live = false
    let turns = AgentEditTurns()
    var calls = [String]()
    init(_ fixture: SidebarFixture) { self.fixture = fixture }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        Task { @MainActor in
            do {
                let request = try NotesPluginRequest(message.body)
                let group = fixture.group
                switch request {
                case .getWorkspace, .getActiveDocument:
                    let folder: [String: Any] = ["id":group.generation, "roots":group.roots, "name":"test", "path":fixture.base.path]
                    var response: [String: Any] = ["workspace":folder,"sidebar":[],"document":NSNull()]
                    if live, case .getActiveDocument = request, let snapshot = try await fixture.editor.activeDocumentSnapshot() {
                        var doc: [String:Any] = ["id": OpenDocumentReferences.id(snapshot.file), "title":snapshot.file.lastPathComponent,
                            "text":snapshot.text, "editableSelection":snapshot.editableSelection,
                            "canEditDocument":snapshot.canEditDocument]
                        doc["selection"] = snapshot.selection
                        doc["selectionSource"] = snapshot.selectionSource
                        doc["selectionRevision"] = snapshot.selectionRevision
                        doc["documentRevision"] = snapshot.documentRevision
                        response["document"] = doc
                    }
                    replyHandler(response,nil)
                case .getSelection(let scope) where live:
                    let value = try await turns.capture(scope, editor: fixture.editor, group: group)
                    replyHandler(["token":value.token,"scope":scope.rawValue,"text":value.text,
                                  "documentID":OpenDocumentReferences.id(value.file),"selectionRevision":value.revision],nil)
                case .replaceSelection(let token, let text) where live:
                    try await turns.replace(token, text: text, editor: fixture.editor, group: group)
                    calls.append(text)
                    replyHandler(["applied":true],nil)
                case .releaseSelection(let token) where live:
                    turns.release(token, editor: fixture.editor)
                    replyHandler([:],nil)
                case .workspaceRequest(let id, let call):
                    calls.append(call.action.rawValue)
                    replyHandler(try await call.perform(id:id,group:group,editor:fixture.editor),nil)
                default: replyHandler(nil,"Unexpected editor request")
                }
            } catch { replyHandler(nil,error.localizedDescription) }
        }
    }
}

extension WorkspaceSidebarTests {
    private func testPanel(_ f: SidebarFixture, live: Bool = false) async throws -> (WKWebView, SidebarBridge, Process) {
        let project = URL(fileURLWithPath:#filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let process = Process()
        process.executableURL = URL(fileURLWithPath:"/usr/bin/env")
        process.arguments = ["node",project.appendingPathComponent("Plugins/NotesAgent/test/panel-runtime.mjs").path,f.base.path]
        try process.run()
        var started = false
        defer { if !started && process.isRunning { process.terminate() } }
        let ready = f.base.appendingPathComponent("url")
        for _ in 0..<150 where process.isRunning && !FileManager.default.fileExists(atPath:ready.path) {
            try await Task.sleep(for:.milliseconds(30))
        }
        let url = try #require(URL(string:try String(contentsOf:ready,encoding:.utf8)))
        let config = WKWebViewConfiguration()
        config.preferences.inactiveSchedulingPolicy = .none
        config.websiteDataStore = .nonPersistent()
        let bridge = SidebarBridge(f)
        bridge.live = live
        config.userContentController.addScriptMessageHandler(bridge, contentWorld:.page, name:"notesPlugin")
        config.userContentController.addUserScript(WKUserScript(source:
            "Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>'visible'});",
            injectionTime:.atDocumentStart,forMainFrameOnly:true))
        let view = WKWebView(frame:NSRect(x:0,y:0,width:410,height:700),configuration:config)
        // This test only needs the JS bridge. Keep it offscreen to avoid changing another WebKit test's selection.
        view.load(URLRequest(url:url))
        for _ in 0..<180 {
            if (try? await view.evaluateJavaScript("!!document.querySelector('#agent-panel')?.shadowRoot?.querySelector('.cin')")) as? Bool == true { break }
            try await Task.sleep(for:.milliseconds(40))
        }
        started = true
        return (view, bridge, process)
    }

    @Test func panelThroughMCPToSQLite() async throws {
        _ = NSApplication.shared
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try await f.start()
        try f.write(f.a,"assets/附件.bin",Data([0,255,13,10]))
        try await f.editor.open(f.a.appendingPathComponent(f.names[1]))
        let parent = try await f.create(f.left, name:"Projects")
        _ = try await f.sidebar(f.left, "assign", ["targetID":parent,"paths":Array(f.names.prefix(2))])
        let (view, bridge, process) = try await testPanel(f)
        defer { view.stopLoading(); if process.isRunning { process.terminate() } }
        let result = try await view.callAsyncJavaScript("""
            const root = document.querySelector('#agent-panel').shadowRoot;
            const input = root.querySelector('.cin');
            input.value = 'sidebar-smoke';
            input.dispatchEvent(new Event('input'));
            input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
            for (const until = Date.now() + 9000; Date.now() < until;) {
              const feed = root.querySelector('.feed').textContent;
              if (feed.includes('侧栏已变化') || feed.includes('Error') || feed.includes('mismatch')) return feed.slice(-600);
              if (feed.includes('sidebar-done') && feed.includes('侧栏 · 新建分类 1 项，已归类 2 项')) return "ok";
              await new Promise(resolve=>setTimeout(resolve,40));
            }
            return root.querySelector('.feed').textContent.slice(-600);
            """,arguments:[:],in:nil,contentWorld:.page)
        #expect(result as? String == "ok")
        #expect(bridge.calls == ["workspace_categories","workspace_compare","workspace_links","document_outline","workspace_copy",
                                 "list_open_tabs","get_active_document","reveal_range","set_selection","get_selection","list_selections",
                                 "workspace_categories","workspace_sidebar","workspace_sidebar","workspace_categories","sidebar_history"])
        let target = f.group.members[1]
        let destID = try #require(target.categories.first { $0.name == "Projects" }?.id)
        #expect(target.sidebarFileChildren[destID]?.count == 2)
        #expect(target.sidebarFileChildren[nil]?.count == 1)
        let followUp = try await view.callAsyncJavaScript("""
            const root = document.querySelector('#agent-panel').shadowRoot;
            const input = root.querySelector('.cin');
            input.value = 'sidebar-undo';
            input.dispatchEvent(new Event('input'));
            input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
            for (const until = Date.now() + 9000; Date.now() < until;) {
              const feed = root.querySelector('.feed').textContent;
              if (feed.includes('undo-done') && feed.includes('已撤销该轮侧栏整理')) return "ok";
              await new Promise(resolve=>setTimeout(resolve,40));
            }
            return root.querySelector('.feed').textContent.slice(-600);
            """,arguments:[:],in:nil,contentWorld:.page)
        #expect(followUp as? String == "ok")
        #expect(Array(bridge.calls.suffix(3)) == ["sidebar_history","sidebar_history","sidebar_undo"])
        #expect(target.categories.isEmpty && target.files.allSatisfy { $0.categoryID == nil })
        #expect(f.group.members[0].categories.first?.name == "Projects")
        #expect(try Data(contentsOf:f.b.appendingPathComponent("assets/附件.bin")) == Data([0,255,13,10]))
        try await f.editor.close(f.a.appendingPathComponent(f.names[1]))
    }
}

extension WorkspaceSidebarTests {
    @Test func panelEditsUnopenedDocumentsThroughMCP() async throws {
        _ = NSApplication.shared
        let f = try SidebarFixture()
        defer { f.editor.shutdown(); f.cleanup() }
        try await f.start()
        let (view, bridge, process) = try await testPanel(f, live: true)
        defer { view.stopLoading(); if process.isRunning { process.terminate() } }
        let result = try await view.callAsyncJavaScript("""
            const root = document.querySelector('#agent-panel').shadowRoot;
            const input = root.querySelector('.cin');
            input.value = 'no-tabs:' + workspace;
            input.dispatchEvent(new Event('input'));
            input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
            for (const until = Date.now()+8000; Date.now()<until;) {
                if (root.querySelector('.feed').textContent.includes('no-tabs-done')) return 'ok';
                await new Promise(resolve=>setTimeout(resolve,40));
            }
            return root.querySelector('.feed').textContent.slice(-400);
            """, arguments:["workspace":f.left], in:nil, contentWorld:.page)
        #expect(result as? String == "ok")
        #expect(bridge.calls == ["list_open_tabs","workspace_read","workspace_edit","workspace_read",
                                 "workspace_read","workspace_edit","workspace_read","list_open_tabs"])
        #expect(f.editor.documents.isEmpty && f.editor.document == nil)
        for name in f.names.prefix(2) {
            let file = f.a.appendingPathComponent(name)
            #expect(f.editor.webView(for: file) == nil)
            #expect(try String(contentsOf:file,encoding:.utf8) == "Projects 后台改写不会决定分类")
            #expect(try String(contentsOf:f.b.appendingPathComponent(name),encoding:.utf8) == "Projects 正文不会决定分类")
        }
    }

    @Test func collapsedTreesAndPaging() async throws {
        _ = NSApplication.shared
        let f = try SidebarFixture()
        defer { f.cleanup() }
        for i in 1...148 { try Data().write(to:f.a.appendingPathComponent("extra-\(i).bin")) }
        try await f.start()
        let root = try await f.create(f.right, name:"Projects")
        let nested = try await f.create(f.right, name:"资料", parent:root)
        _ = try await f.sidebar(f.right, "assign", ["paths":f.names,"targetID":nested])
        let first = try await f.invoke("categories", [:])
        let next = try #require(first["nextOffset"] as? Int)
        let second = try await f.invoke("categories", ["offset":next])
        let rows = try #require(second["entries"] as? [[String:Any]])
        #expect(first["totalEntries"] as? Int == 156)
        #expect(next == 150 && second["nextOffset"] == nil && rows.count == 6)
        #expect(rows.filter { $0["workspace"] as? String == f.right }.count == 5)
        let empty = try await f.invoke("categories",["name":"not-in-tree"])
        #expect(empty["totalEntries"] as? Int == 0)
        await #expect(throws: (any Error).self) { _ = try await f.invoke("categories",["workspace":"bogus"]) }

        let sidebar = NotesFileSidebar(library:f.group.active, isVisible:true, selectedCategory:.constant(nil),
            activeFile:nil, importing:false, importFeedback:nil, onOpen:{_ in}, onAdd:{_,_ in}, onDrop:{_,_ in false},
            onWorkspace:{_ in}, onFileAction:{_ in}, actionsDisabled:false, group:f.group)
        var outline = NotesOutline(sidebar:sidebar,categorySameLevelOnly:false,revision:1)
        let coordinator = outline.makeCoordinator()
        let tree = NoteTreeView()
        let column = NSTableColumn(identifier:.init("test"))
        tree.addTableColumn(column)
        tree.outlineTableColumn = column
        tree.dataSource = coordinator
        tree.delegate = coordinator
        coordinator.update(outline,tree)
        let previousRows = tree.numberOfRows
        let args: [String:Any] = ["categoryID":root, "recursive":true]
        _ = try await f.sidebar(f.right,"expand",args)
        outline.sidebar.disclosure = f.group.disclosure
        coordinator.update(outline,tree)
        #expect(tree.numberOfRows == previousRows + 4)
        _ = try await f.sidebar(f.right,"collapse",args)
        outline.sidebar.disclosure = f.group.disclosure
        coordinator.update(outline,tree)
        #expect(tree.numberOfRows == previousRows)
        let all = try await f.invoke("categories",["workspace":f.right,"categoryID":root])
        #expect(all["totalEntries"] as? Int == 5)
    }
}

extension WorkspaceSidebarTests {
    @Test func twoBackgroundMCPWritesWithAnotherDocumentActive() async throws {
        _ = NSApplication.shared
        let f = try SidebarFixture()
        defer { f.editor.shutdown(); f.cleanup() }
        let source = "<p>重复</p>\n<p>重复</p>"
        let a = f.a.appendingPathComponent("A.html")
        let b = f.b.appendingPathComponent("B.html")
        let c = f.a.appendingPathComponent("C.html")
        for file in [a, b, c] { try Data(source.utf8).write(to: file) }
        try await f.start()
        try await f.editor.open(a)
        try await f.editor.setEditMode(true)
        #expect(try await f.editor.locateSource(for: a, expected: source, range: 13..<15, select: true))
        let (view, bridge, process) = try await testPanel(f, live: true)
        defer { view.stopLoading(); if process.isRunning { process.terminate() } }
        func send(_ name: String) async throws {
            let status = try await view.callAsyncJavaScript("""
                const root = document.querySelector('#agent-panel').shadowRoot;
                if (name === 'B') root.querySelector('.hd button:nth-child(2)').click();
                window.dispatchEvent(new Event('pmaster-note-context-change'));
                for (const deadline=Date.now()+5000;Date.now()<deadline;) {
                    if (root.querySelector('.cselection')?.textContent.includes(name+'.html')) {
                        const input = root.querySelector('.cin');
                        input.value = 'edit-original-'+name;
                        input.dispatchEvent(new Event('input'));
                        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
                        return 'sent';
                    }
                    await new Promise(r=>setTimeout(r,35));
                }
                return root.textContent.slice(-300);
            """, arguments:["name":name], in:nil, contentWorld:.page)
            try #require(status as? String == "sent")
            let signal = f.base.appendingPathComponent("captured-" + name)
            for _ in 0..<150 where !FileManager.default.fileExists(atPath: signal.path) {
                try await Task.sleep(for: .milliseconds(30))
            }
            let feed = try await view.evaluateJavaScript("document.querySelector('#agent-panel').shadowRoot.querySelector('.feed').textContent")
            try #require(FileManager.default.fileExists(atPath: signal.path), "No edit grant for \(name): \(feed ?? "")")
        }
        try await send("A")
        try await f.editor.open(b, addingPreview: true)
        #expect(try await f.editor.locateSource(for: b, expected: source, range: 3..<5, select: true))
        try await send("B")
        try await f.editor.open(c, addingPreview: true)
        try await f.editor.close(a)
        try await f.editor.setEditMode(false)
        view.isHidden = true
        _ = try await view.evaluateJavaScript("""
            delete document.visibilityState;
            document.dispatchEvent(new Event('visibilitychange'));
            """)
        #expect(try await view.evaluateJavaScript("document.visibilityState") as? String == "hidden")
        try Data().write(to: f.base.appendingPathComponent("finish-edits"))
        for _ in 0..<180 where bridge.calls.count < 2 { try await Task.sleep(for: .milliseconds(35)) }
        #expect(Set(bridge.calls) == ["来自对话A","来自对话B"])
        #expect(try String(contentsOf: a, encoding: .utf8) == "<p>重复</p>\n<p>来自对话A</p>")
        #expect(try String(contentsOf: b, encoding: .utf8) == "<p>来自对话B</p>\n<p>重复</p>")
        #expect(try String(contentsOf: c, encoding: .utf8) == source)
        #expect(f.editor.document?.file == c && f.editor.previews.files == [b,c])
    }
}
