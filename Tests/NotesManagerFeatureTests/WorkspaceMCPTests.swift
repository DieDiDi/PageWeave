import AppKit
import Testing
import WebKit
@testable import NotesContentFeature
@testable import NotesManagerFeature

extension SidebarFixture {
    func tool(_ name: String, _ args: [String:Any] = [:], grant: String? = nil) async throws -> [String:Any] {
        let request = try NotesPluginRequest(["method":"workspaceRequest","params":[
            "id":grant ?? group.generation, "name":name, "args":args, "turnID":turn.uuidString]])
        guard case let .workspaceRequest(id, call) = request else { throw CancellationError() }
        let result = try await call.perform(id:id,group:group,editor:editor)
        #expect(JSONSerialization.isValidJSONObject(result))
        return result
    }

    func write(_ root: URL, _ name: String, _ data: Data) throws {
        let file = root.appendingPathComponent(name)
        try FileManager.default.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
        try data.write(to:file)
    }

    func write(_ root: URL, _ name: String, _ text: String) throws {
        try write(root,name,Data(text.utf8))
    }
}

@Suite @MainActor struct WorkspaceMCPTests {
    @Test func undoEntireTurnAfterReopenAndKeepUnrelatedFiles() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try await f.start()
        let turn = f.turn
        for key in [f.left,f.right] {
            let root = try await f.create(key,name:"项目")
            let child = try await f.create(key,name:"实验",parent:root)
            _ = try await f.sidebar(key,"assign",["paths":f.names,"targetID":child])
            _ = try await f.sidebar(key,"update",["categoryID":child,"name":"结果","colorHex":"#ff0000"])
        }
        _ = try await f.sidebar(f.left,"add_shortcut",["sourceWorkspace":f.right,"path":f.names[0],"targetID":"root"])
        _ = try await f.sidebar(f.right,"collapse",["categoryID":"root"])
        try f.write(f.a,"后来写的.md","应保留")
        try f.write(f.b,f.names[1],"正文更新")
        for member in f.group.members { await member.openWorkspace(member.workspace) }
        let history = try await f.tool("sidebar_history")
        let entries = try #require(history["turns"] as? [[String:Any]])
        #expect(entries.count == 1)
        let item = try #require(entries.first)
        #expect(item["turnID"] as? String == turn.uuidString)
        #expect(item["operations"] as? [String:Int] == ["create":4,"assign":2,"update":2,"add_shortcut":1])
        #expect((item["workspaces"] as? [String])?.count == 2)
        #expect(!String(describing:history).contains(f.base.path))
        let detail = try await f.tool("sidebar_history",["turnID":turn.uuidString])
        #expect(!String(describing:detail).contains(f.base.path))
        let changes = try #require(detail["entries"] as? [[String:Any]])
        #expect(changes.contains { $0["kind"] as? String == "shortcuts" && ($0["after"] as? [String:Any])?["name"] as? String == f.names[0] })
        #expect(changes.filter { $0["operation"] as? String == "assign" }.count == 6)
        f.turn = UUID()
        let reply = try await f.tool("sidebar_undo",["turnID":turn.uuidString])
        #expect(reply["undone"] as? Bool == true)
        for member in f.group.members {
            #expect(member.categories.isEmpty)
            #expect(member.files.allSatisfy { !$0.isShortcut && $0.categoryID == nil })
        }
        #expect(f.group.members[0].files.count == f.names.count+1)
        #expect(try String(contentsOf:f.b.appendingPathComponent(f.names[1]),encoding:.utf8) == "正文更新")
        let later = try await f.tool("sidebar_history")
        #expect((later["turns"] as? [[String:Any]])?.first?["undone"] as? Bool == true)
        await #expect(throws: (any Error).self) { _ = try await f.tool("sidebar_undo",["turnID":turn.uuidString]) }
    }

    @Test func undoRejectsLaterChangesAcrossRootsAtomically() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try await f.start()
        let first = try await f.create(f.left,name:"A")
        let second = try await f.create(f.right,name:"B")
        _ = try await f.sidebar(f.right,"assign",["targetID":second, "paths":[f.names[0]]])
        let original = try #require(f.group.members[1].files.first { $0.name == f.names[0] })
        #expect(await f.group.members[1].move(original.id,to:nil))
        await #expect(throws: (any Error).self) { _ = try await f.group.undoSidebar(turn:nil,generation:f.group.generation) }
        for member in f.group.members { await member.openWorkspace(member.workspace) }
        #expect(f.group.members[0].categories.first?.id.uuidString == first)
        #expect(f.group.members[1].categories.first?.id.uuidString == second)
        #expect(f.group.members[1].files.allSatisfy { $0.categoryID == nil })
    }

    @Test func undoRestoresDeletedTreeAndShortcutsWithoutChangingOriginals() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try await f.start()
        let parent = try await f.create(f.left,name:"Projects")
        let id = try await f.create(f.left,name:"资料",parent:parent)
        let shortcut = try await f.sidebar(f.left,"add_shortcut",["sourceWorkspace":f.right,"path":f.names[0],"targetID":id])
        _ = try await f.sidebar(f.left,"assign",["paths":f.names,"targetID":id])
        let item = try #require(shortcut["itemID"] as? String)
        let library = f.group.members[0]
        let oldFiles = Set(library.files.map(\.id))
        f.turn = UUID()
        _ = try await f.sidebar(f.left,"remove_category",["categoryID":parent])
        _ = try await f.sidebar(f.left,"remove_shortcuts",["itemIDs":[item]])
        #expect(library.files.count == 3 && library.categories.isEmpty)
        _ = try await f.group.undoSidebar(turn:nil,generation:f.group.generation)
        #expect(library.categories.count == 2)
        #expect(Set(library.files.map(\.id)) == oldFiles)
        #expect(library.files.allSatisfy { $0.categoryID?.uuidString == id })
        #expect(library.files.first { $0.isShortcut }?.fileURL.path == f.b.appendingPathComponent(f.names[0]).path)
    }
}

extension WorkspaceMCPTests {
    @Test func compareBinaryContentAndCollidingNames() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        let binary = Data([0,255,1,2,3])
        try f.write(f.a,"图/实验.bin",binary)
        try f.write(f.b,"other",binary)
        try f.write(f.b,"实验.bin",Data([0,255,2,1,3]))
        try f.write(f.a,".mdai/private","hidden")
        try FileManager.default.createSymbolicLink(at:f.a.appendingPathComponent("symbolic"),withDestinationURL:f.b)
        try await f.start()
        let duplicates = try await f.tool("workspace_compare",["filter":"duplicates"])
        #expect(duplicates["scanned"] as? Int == 9)
        #expect(duplicates["duplicateGroups"] as? Int == 2)
        #expect(duplicates["conflictingNames"] as? Int == 1)
        #expect(duplicates["totalEntries"] as? Int == 8)
        let scoped = try await f.tool("workspace_compare",["workspace":f.left,"paths":["图/实验.bin"],
            "otherWorkspace":f.right,"otherPaths":["other","实验.bin"],"filter":"conflicts"])
        let rows = try #require(scoped["entries"] as? [[String:Any]])
        #expect(rows.count == 2 && rows.allSatisfy { $0["sameNameDifferentContent"] as? Bool == true })
        #expect(Set(rows.compactMap { $0["sha256"] as? String }).count == 2)
        #expect(rows.allSatisfy { $0["bytes"] as? Int == 5 && $0["content"] == nil })
        let flat = try await f.tool("workspace_compare",["workspace":f.left,"recursive":false])
        #expect(flat["scanned"] as? Int == 3)
        for args: [String:Any] in [["paths":["README.md"]], ["workspace":"missing"],["otherPaths":["file"]],
                                 ["workspace":f.left,"paths":["symbolic/other"]],["workspace":f.left,"paths":[".mdai/private"]]] {
            await #expect(throws: (any Error).self) { _ = try await f.tool("workspace_compare",args) }
        }
    }

    @Test func attachmentReferencesBacklinksAndBatchCopy() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        let md = """
        # 实验
        ![图](图/样本%20一.png "样本")
        [详情](报告.html#表) 和 [[笔记|引用]]
        [缺失](缺失.pdf)
        [链接](https://example.org/private?q=secret)
        `![代码](忽略.png)`
        [越界](../x.txt)
        """
        let html = """
        <link rel="stylesheet" href="样式/main.css">
        <a href="综述.md">返回</a><img src="图/样本%20一.png?x=y">
        <script>throw new Error('do not execute')</script>
        """
        try f.write(f.a,"综述.md",md)
        try f.write(f.a,"报告.html",html)
        try f.write(f.a,"笔记.md","[图][demo]\n\n[demo]: 图/样本%20一.png")
        try f.write(f.a,"图/样本 一.png",Data([0,255,33]))
        try f.write(f.a,"样式/main.css","@import 'more.css'; /* url(missing.jpg) */")
        try f.write(f.a,"样式/more.css","@import 'main.css'; body{background:url('../图/背景.png')}")
        try f.write(f.a,"图/背景.png",Data([0,255,34]))
        try await f.start()
        let links = try await f.tool("workspace_links",["workspace":f.left,"path":"综述.md"])
        #expect(links["incoming"] as? Int == 1)
        #expect(links["missing"] as? Int == 1)
        let rows = try #require(links["entries"] as? [[String:Any]])
        #expect(rows.contains { $0["kind"] as? String == "wiki" && $0["path"] as? String == "笔记.md" })
        #expect(rows.contains { $0["status"] as? String == "out_of_scope" })
        #expect(!String(describing:rows).contains("secret"))
        let image = try await f.tool("workspace_links",["workspace":f.left,"path":"图/样本 一.png"])
        #expect(image["incoming"] as? Int == 3)
        var args: [String:Any] = ["workspace":f.left,"destinationWorkspace":f.right,"paths":["综述.md","报告.html"],
                                   "includeAttachments":true,"dryRun":true]
        let preview = try await f.tool("workspace_copy",args)
        #expect(preview["planned"] as? Int == 6)
        #expect(preview["skippedLinks"] as? Int == 3)
        #expect(!FileManager.default.fileExists(atPath:f.b.appendingPathComponent("综述.md").path))
        args["dryRun"] = false
        let copied = try await f.tool("workspace_copy",args)
        #expect(copied["copied"] as? Int == 6)
        #expect(f.group.members[1].files.contains { $0.name == "综述.md" })
        for name in ["综述.md","报告.html","图/样本 一.png","样式/main.css","样式/more.css","图/背景.png"] {
            #expect(try Data(contentsOf:f.a.appendingPathComponent(name)) == Data(contentsOf:f.b.appendingPathComponent(name)))
        }
        #expect(!FileManager.default.fileExists(atPath:f.b.appendingPathComponent("笔记.md").path))
        let again = try await f.tool("workspace_copy",args)
        #expect(again["copied"] as? Int == 0 && again["reused"] as? Int == 6)
    }

    @Test func batchConflictsStaleRootsAndRollback() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try f.write(f.a,"a/first.dat","a")
        try f.write(f.a,"z.dat","z")
        try f.write(f.b,"z.dat","old")
        try await f.start()
        var args: [String:Any] = ["workspace":f.left,"destinationWorkspace":f.right,"paths":["a/first.dat","z.dat"]]
        let preview = try await f.tool("workspace_copy",args.merging(["dryRun":true]) { _,v in v })
        #expect(preview["conflicts"] as? Int == 1)
        await #expect(throws: (any Error).self) { _ = try await f.tool("workspace_copy",args) }
        #expect(!FileManager.default.fileExists(atPath:f.b.appendingPathComponent("a").path))
        #expect(try String(contentsOf:f.b.appendingPathComponent("z.dat"),encoding:.utf8) == "old")
        args["destinationFolder"] = "batch"
        let plan = try WorkspaceBatch.planCopy(source:f.a,destination:f.b,args:args)
        try f.write(f.b,"batch/z.dat","manual")
        #expect(throws: (any Error).self) { _ = try plan.commit() }
        #expect(!FileManager.default.fileExists(atPath:f.b.appendingPathComponent("batch/a").path))
        #expect(try String(contentsOf:f.b.appendingPathComponent("batch/z.dat"),encoding:.utf8) == "manual")
        try FileManager.default.createSymbolicLink(at:f.b.appendingPathComponent("link"),withDestinationURL:f.a)
        for folder in ["link","../bad",".MdAI","/absolute"] {
            args["destinationFolder"] = folder
            await #expect(throws: (any Error).self) { _ = try await f.tool("workspace_copy",args) }
        }
        let generation = f.group.generation
        await f.group.remove(path:f.b.path)
        args["destinationFolder"] = "another"
        await #expect(throws: (any Error).self) { _ = try await f.tool("workspace_copy",args,grant:generation) }
        await #expect(throws: (any Error).self) { _ = try await f.tool("workspace_copy",args) }
    }
}

extension WorkspaceMCPTests {
    @Test func markdownStructureAndUTF16Boundaries() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        let source = """
        # 主题 😃
        前言

        ## 重复
        |列 1|列 2|
        |---|---|
        |a|b|

        ## 重复
        ~~~md
        # 不是标题
        ~~~
        """
        try f.write(f.a,"标题.md","\u{FEFF}"+source.replacingOccurrences(of:"\n",with:"\r\n"))
        try await f.start()
        let args: [String:Any] = ["workspace":f.left,"path":"标题.md"]
        let outline = try await f.tool("document_outline",args)
        let entries = try #require(outline["entries"] as? [[String:Any]])
        #expect(outline["length"] as? Int == source.utf16.count)
        #expect(entries.compactMap { $0["kind"] as? String } == ["heading","heading","table","heading","code"])
        #expect(entries[1]["sectionEnd"] as? Int == entries[3]["from"] as? Int)
        #expect(entries[2]["line"] as? Int == 5)
        let revision = try #require(outline["revision"] as? String)
        let range = try DocumentLocation.locate(source,args:["text":"## 重复","occurrence":2],revision:revision)
        #expect(range.lowerBound == entries[3]["from"] as? Int)
        #expect(range.upperBound == entries[3]["to"] as? Int)
        let filtered = try await f.tool("document_outline",args.merging(["query":"重复","kind":"heading"]) { _,v in v })
        #expect(filtered["totalEntries"] as? Int == 2)
        for params: [String:Any] in [["text":"重复"],["text":"不存在"],["text":"重复","occurrence":3],
                                   ["revision":"old","from":0,"to":2],["from":0,"to":1],
                                   ["from":0,"to":6,"revision":revision],["from":0,"to":Int.max,"revision":revision]] {
            #expect(throws:(any Error).self) { _ = try DocumentLocation.locate(source,args:params,revision:revision) }
        }
        #expect(throws:(any Error).self) { _ = try DocumentLocation.locate("aaa",args:["text":"aa"],revision:"r") }
        let big = String(repeating:"a",count:59_999) + "🌎结束"
        #expect(try DocumentLocation.page(big,offset:0)["nextOffset"] as? Int == 59_999)
        #expect(try DocumentLocation.page(big,offset:59_999)["content"] as? String == "🌎结束")
        #expect(throws:(any Error).self) { _ = try DocumentLocation.page(big,offset:60_000) }
    }

    @Test func liveHTMLTabsLocationsAndStaleRevision() async throws {
        _ = NSApplication.shared
        let f = try SidebarFixture()
        defer { f.cleanup() }
        let source = "<h1>😃文档</h1>\n<div id='card'>示例</div>\n<table><tr><td>示例</td></tr></table>"
        try f.write(f.a,"一.html",source)
        try f.write(f.a,"二.html","<h2>另一个</h2>")
        try await f.start()
        let one = f.a.appendingPathComponent("一.html")
        let two = f.a.appendingPathComponent("二.html")
        try await f.editor.open(one)
        try await f.editor.open(two)
        let tabs = try await f.tool("list_open_tabs")
        let rows = try #require(tabs["entries"] as? [[String:Any]])
        let target = try #require(rows.first { $0["path"] as? String == "一.html" }?["tabID"] as? String)
        #expect(rows.contains { $0["path"] as? String == "二.html" && $0["active"] as? Bool == true })
        let outline = try await f.tool("document_outline",["tabID":target,"kind":"table"])
        #expect(outline["totalEntries"] as? Int == 1)
        let table = try #require((outline["entries"] as? [[String:Any]])?.first)
        let revision = try #require(outline["revision"] as? String)
        #expect(table["line"] as? Int == 3)
        #expect(f.editor.document?.file == two)
        let range: [String:Any] = ["tabID":target, "from":try #require(table["from"] as? Int),
                                    "to":try #require(table["to"] as? Int),"revision":revision]
        _ = try await f.tool("reveal_range",range)
        #expect(f.editor.document?.file == one)
        #expect(try await f.tool("get_selection")["hasSelection"] as? Bool == false)
        _ = try await f.tool("set_selection",["text":"示例","occurrence":2])
        let selection = try await f.tool("get_selection")
        #expect(selection["text"] as? String == "示例")
        #expect(selection["source"] as? String == "source")
        #expect(selection["revision"] as? String == revision)
        #expect(selection["from"] as? Int == (source as NSString).range(of:"示例",options:.backwards).location)
        _ = try await f.tool("reveal_range",["text":"文档"])
        #expect(try await f.tool("get_selection")["from"] as? Int == selection["from"] as? Int)
        let list = try await f.tool("list_selections")
        #expect((list["entries"] as? [[String:Any]])?.count == 1)
        let active = try await f.tool("get_active_document")
        #expect(active["content"] as? String == source)
        let owner = UUID()
        let lease = try await f.editor.captureScriptSelection(scope:.selection,owner:owner)
        try await f.editor.replaceScriptSelection(token:lease.token,text:"新内容",owner:owner)
        await #expect(throws:(any Error).self) { _ = try await f.tool("set_selection",range) }
        #expect(try await f.tool("get_active_document")["revision"] as? String != revision)
        #expect(try await f.tool("document_outline",["tag":"td","query":"新内容"])["totalEntries"] as? Int == 1)
        #expect(try String(contentsOf:one,encoding:.utf8) == source)
        try await f.editor.close(two)
        try await f.editor.close(one)
    }
}

extension WorkspaceMCPTests {
    /// Use the actual bundled Monaco model and editor, substituting only the Yank Note host facade.
    @Test func liveMonacoHighlightAndSelection() async throws {
        _ = NSApplication.shared
        let f = try SidebarFixture()
        defer { f.cleanup() }
        let project = URL(fileURLWithPath:#filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        try FileManager.default.copyItem(at:project.appendingPathComponent("Vendor/YankNote/node_modules/monaco-editor/min/vs"),
                                         to:f.base.appendingPathComponent("vs"))
        try f.write(f.base,"test.html",#"""
            <!doctype html><meta charset="UTF-8"><body>
            <div style="width:520px;height:290px" id="editor"></div>
            <script src="vs/loader.js"></script>
            <script>
              require.config({paths:{vs:'vs'}});
              require(['vs/editor/editor.main'], () => {
                const instance = monaco.editor.create(document.getElementById('editor'), {
                  value: '😃第一行\r\n别的内容\r\n要定位的段落', minimap:{enabled:false}, language:'plaintext'
                });
                window.ctx = {
                  args:{}, store:{state:{currentFile:{status:true,absolutePath:'fixture.md'},showView:false,showEditor:true}},
                  doc:{isMarkdownFile:()=>true,toUri:()=>instance.getModel().uri.toString()},
                  editor:{isDefault:()=>true,getEditor:()=>instance,getMonaco:()=>monaco},
                  view:{getViewDom:()=>null}, registerHook(){}
                };
              });
            </script>
            """#)
        let config = WKWebViewConfiguration()
        config.preferences.inactiveSchedulingPolicy = .none
        config.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame:NSRect(x:0,y:0,width:550,height:330),configuration:config)
        defer { view.stopLoading() }
        view.loadFileURL(f.base.appendingPathComponent("test.html"),allowingReadAccessTo:f.base)
        for _ in 0..<200 {
            if (try? await view.evaluateJavaScript("!!window.ctx")) as? Bool == true { break }
            try await Task.sleep(for:.milliseconds(30))
        }
        let source = "😃第一行\n别的内容\n要定位的段落"
        let range = (source as NSString).range(of:"定位")
        func locate(_ select: Bool, _ expected: String) async throws -> Bool {
            try await view.callAsyncJavaScript(NotesContentController.markdownLocateScript,
                arguments:["path":"fixture.md","expected":expected,"from":range.location,"to":NSMaxRange(range),"select":select],
                in:nil,contentWorld:.page) as? Bool == true
        }
        #expect(try await locate(false,source))
        let marked = try await view.evaluateJavaScript("""
            (() => {
                const e = ctx.editor.getEditor(), m = e.getModel();
                const hit = m.getAllDecorations().find(d => d.options.inlineClassName === 'pageweave-preview-match');
                return e.getSelection().isEmpty() && hit && m.getValueInRange(hit.range);
            })()
            """)
        #expect(marked as? String == "定位")
        #expect(try await locate(true,source))
        #expect(try await locate(true,"stale") == false)
        let selected = try await view.evaluateJavaScript("ctx.editor.getEditor().getModel().getValueInRange(ctx.editor.getEditor().getSelection())")
        #expect(selected as? String == "定位")
    }
}

extension WorkspaceMCPTests {
    @Test func disconnectDoesNotPartiallyUndoOneTurn() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try await f.start()
        _ = try await f.create(f.left,name:"A")
        _ = try await f.create(f.right,name:"B")
        await f.group.remove(path:f.b.path)
        let history = try await f.tool("sidebar_history")
        let latest = try #require((history["turns"] as? [[String:Any]])?.first)
        #expect(latest["missingWorkspaces"] as? Int == 1)
        #expect(latest["canUndo"] as? Bool == false)
        #expect(!String(describing:history).contains(f.right))
        await #expect(throws: (any Error).self) { _ = try await f.group.undoSidebar(turn:nil,generation:f.group.generation) }
        #expect(f.group.members.first?.categories.first?.name == "A")
        try await f.group.add(f.b)
        _ = try await f.group.undoSidebar(turn:nil,generation:f.group.generation)
        #expect(f.group.members.allSatisfy { $0.categories.isEmpty })
    }
}

extension WorkspaceMCPTests {
    @Test func auditBrokenAnchorsAndSharedResourcesAcrossOneRoot() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try f.write(f.a,"笔记.md","""
            # 共同 章节
            [本章](#共同-章节)
            [上一章](#丢失)
            ![图片](assets/shared.jpg)
            [页面](子页/page.html#exists)
            [遗失文件](missing.pdf)
            """)
        try f.write(f.a,"子页/page.html","""
            <h1 id="exists">Title</h1><a name="also-here"></a>
            <a href="#also-here">Same</a><a href="#gone">Gone</a>
            <a href="../笔记.md#共同-章节">Intro</a>
            <img src="../assets/shared.jpg"><img src="../assets/shared.jpg">
            """)
        try f.write(f.a,"assets/shared.jpg",Data([1,2,3]))
        try await f.start()
        let audit = try await f.tool("workspace_links",["workspace":f.left,"filter":"broken"])
        #expect(audit["missing"] as? Int == 1)
        #expect(audit["missingAnchors"] as? Int == 2)
        #expect(audit["totalEntries"] as? Int == 3)
        let rows = try #require(audit["entries"] as? [[String:Any]])
        #expect(rows.contains { $0["source"] as? String == "笔记.md" && $0["line"] as? Int == 3 })
        let shared = try await f.tool("workspace_links",["workspace":f.left,"filter":"shared"])
        let resources = try #require(shared["entries"] as? [[String:Any]])
        #expect(resources.count == 3)
        #expect(resources.allSatisfy { $0["referringDocuments"] as? Int == 2 && $0["path"] as? String == "assets/shared.jpg" })
        let one = try await f.tool("workspace_links",["workspace":f.left,"path":"笔记.md","backlinks":false])
        #expect(one["missingAnchors"] as? Int == 1)
        #expect(one["incoming"] as? Int == 0)
    }
}

extension WorkspaceMCPTests {
    @Test func changedInputAndReusedDestinationInvalidateCopy() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try f.write(f.a,"new.txt","initial")
        try await f.start()
        let args: [String:Any] = ["paths":["new.txt","README.md"]]
        let before = try WorkspaceBatch.planCopy(source:f.a,destination:f.b,args:args)
        try f.write(f.a,"new.txt","newer source")
        #expect(throws:(any Error).self) { _ = try before.commit() }
        let after = try WorkspaceBatch.planCopy(source:f.a,destination:f.b,args:args)
        try f.write(f.b,"README.md","newer destination")
        #expect(throws:(any Error).self) { _ = try after.commit() }
        #expect(!FileManager.default.fileExists(atPath:f.b.appendingPathComponent("new.txt").path))
        let success = try WorkspaceBatch.planCopy(source:f.a,destination:f.b,args:["paths":["new.txt"]]).commit()
        try f.write(f.b,"new.txt","edited after copying")
        #expect(throws:(any Error).self) { try success.rollback() }
        #expect(try String(contentsOf:f.b.appendingPathComponent("new.txt"),encoding:.utf8) == "edited after copying")
    }
}

extension WorkspaceMCPTests {
    @Test func undoCannotCreateCategoryCycleAfterManualMove() async throws {
        let f = try SidebarFixture()
        defer { f.cleanup() }
        try await f.start()
        let parent = try await f.create(f.left,name:"原上级")
        let child = try await f.create(f.left,name:"原下级",parent:parent)
        f.turn = UUID()
        _ = try await f.sidebar(f.left,"move",["categoryID":child,"targetID":"root"])
        let library = f.group.members[0]
        let parentID = try #require(UUID(uuidString:parent))
        let childID = try #require(UUID(uuidString:child))
        #expect(await library.moveCategory(parentID,to:childID))
        await #expect(throws:(any Error).self) { _ = try await f.group.undoSidebar(turn:f.turn,generation:f.group.generation) }
        await library.openWorkspace(f.a)
        #expect(library.categoriesByID[parentID]?.parentID == childID)
        #expect(library.categoriesByID[childID]?.parentID == nil)
    }
}
