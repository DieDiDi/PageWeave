import AppKit
@testable import NotesContentFeature
@testable import NotesManagerFeature
import Testing
import WebKit

@Suite @MainActor struct WorkspaceAgentTests {
    @Test func directorySwitchingAndFiles() async throws {
        _ = NSApplication.shared
        let fm = FileManager.default
        let base = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        let a = base.appendingPathComponent("A", isDirectory: true)
        let b = base.appendingPathComponent("B", isDirectory: true)
        for dir in [a,b] { try fm.createDirectory(at: dir, withIntermediateDirectories: true) }
        defer { try? fm.removeItem(at: base) }
        let library = NotesLibrary(fileURL: base.appendingPathComponent("legacy.json"))
        let editorURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("HTMLEditor/dist/editor.html")
        let editor = PageWorkspace(editorURL: editorURL)
        await library.openWorkspace(a)
        let first = library.workspaceID
        @MainActor func call(_ name: String, _ args: [String: Any], _ id: String? = nil) async throws -> [String: Any] {
            try await WorkspaceFileRequest("workspace_" + name, args)
                .perform(id: id ?? library.workspaceID, library: library, editor: editor)
        }
        let path = "assets/主题.css"
        _ = try await call("write", ["path": path, "content": "p { color: red }"])
        let found = try await call("search", ["query": "color"])
        #expect((found["entries"] as? [[String: Any]])?.first?["path"] as? String == path)
        let read = try await call("read", ["path": path])
        let version = try #require(read["version"] as? String)
        _ = try await call("edit", ["path": path, "oldText": "red", "newText": "blue", "version": version])
        await #expect(throws: (any Error).self) { _ = try await call("trash", ["path": path, "version": version]) }
        await #expect(throws: (any Error).self) { _ = try await call("write", ["path": path, "content": "overwrite"]) }
        #expect(try String(contentsOf: a.appendingPathComponent(path), encoding: .utf8) == "p { color: blue }")
        _ = try await call("write", ["path": "sample.bin", "content": "AP8=", "encoding": "base64"])
        let bytes = try await call("read", ["path": "sample.bin", "encoding": "base64"])
        #expect(bytes["content"] as? String == "AP8=")
        #expect(library.workspaceID == first)
        try fm.createSymbolicLink(at: a.appendingPathComponent("link"), withDestinationURL: b)
        for bad in ["link/escape", "../outside", "/tmp/escape", ".mdai/library.sqlite", ".MDAI/private"] {
            await #expect(throws: (any Error).self) { _ = try await call("write", ["path": bad, "content": "bad"]) }
        }
        #expect(!fm.fileExists(atPath: b.appendingPathComponent("escape").path))
        let listing = try await call("list", ["recursive": true])
        let paths = try #require(listing["entries"] as? [[String: Any]]).compactMap { $0["path"] as? String }
        #expect(paths.contains(path) && !paths.contains("link") && !paths.contains(".mdai"))
        _ = try await call("trash", ["path": "sample.bin", "version": try #require(bytes["version"] as? String)])
        #expect(!fm.fileExists(atPath: a.appendingPathComponent("sample.bin").path))
        await library.openWorkspace(b)
        await #expect(throws: (any Error).self) { _ = try await call("write", ["path":"x", "content":"bad"], first) }
        _ = try await call("write", ["path":"test.html", "content":"<p>原文</p>"])
        let file = b.appendingPathComponent("test.html")
        try await editor.open(file)
        let doc = try await call("read", ["path": "test.html"])
        _ = try await call("edit", ["path":"test.html", "oldText":"原文", "newText":"更新",
                                    "version": try #require(doc["version"] as? String)])
        #expect(try await editor.activeDocumentSnapshot()?.text == "<p>更新</p>")
        #expect(try String(contentsOf: file, encoding: .utf8) == "<p>更新</p>")
        _ = try await call("write", ["path":"other.html", "content":"<p>另一个标签</p>"])
        let other = b.appendingPathComponent("other.html")
        try await editor.open(other, addingPreview: true)
        let previous = try await call("read", ["path":"test.html"])
        _ = try await call("edit", ["path":"test.html","oldText":"更新","newText":"后台修改",
                                    "version":try #require(previous["version"] as? String)])
        #expect(editor.document?.file == other && editor.documents.count == 2)
        #expect(editor.previews.files == [file, other])
        let preview = try #require(editor.webView(for: file))
        #expect(try await preview.evaluateJavaScript("document.querySelector('iframe').contentDocument.body.textContent") as? String == "后台修改")
        try await editor.open(file)
        #expect(try await editor.activeDocumentSnapshot()?.text == "<p>后台修改</p>")
        try await editor.close(other)
        try await editor.close(file)
        await library.openWorkspace(a)
        await #expect(throws: (any Error).self) { _ = try await call("list", [:], first) }
        await library.openWorkspace(nil)
        await #expect(throws: (any Error).self) { _ = try await call("list", [:]) }
    }

    @Test func markdownPreviewRevealsMatchingSourceLine() async throws {
        _ = NSApplication.shared
        let view = WKWebView(frame: NSRect(x: 0,y: 0,width: 600,height: 400))
        let result = try await view.callAsyncJavaScript("""
            const frame = document.createElement('iframe');
            document.body.appendChild(frame);
            const root = frame.contentDocument.body;
            root.innerHTML = '<p data-first="3" data-last="4"><strong>重复</strong></p>';
            const doc = {}, state = { showView: true, showEditor: true };
            const env = { file: doc, source: '重复\\n\\n**重复**' };
            const model = { uri:'a', getValue:()=>env.source, getVersionId:()=>1, getLineCount:()=>3,
              getOffsetAt:()=>4, getValueInRange:()=>'**重复**', getLineMaxColumn:()=>7,
              getPositionAt:i=>({lineNumber:3,column:i-3}) };
            const ctx = {args:{DOM_ATTR_NAME:{SOURCE_LINE_START:'data-first',SOURCE_LINE_END:'data-last'}},
              view:{getViewDom:()=>root,getRenderEnv:()=>env}, store:{state}, registerHook(){},
              editor:{getEditor:()=>editor}, doc:{toUri:()=>model.uri} };
            let revealed, marked;
            const editor = { getOption:()=>false, getModel:()=>model, getSelections:()=>[], hasTextFocus:()=>false,
              onDidFocusEditorText(){}, onDidChangeCursorSelection(){}, onDidChangeModel(){}, onDidChangeModelContent(){},
              createDecorationsCollection:()=>({set(items){marked=items[0].range},clear(){marked=null}}),
              revealRangeInCenterIfOutsideViewport(range){revealed=range} };
            const monaco = {editor:{EditorOption:{},ScrollType:{Immediate:1}},
              Range:class { constructor(...coordinates){this.coordinates=coordinates} }};
            """ + "\n" + NotesContentController.pluginSelectionState + "\n" + """
            currentPluginSelection();
            const node = root.querySelector('strong').firstChild;
            root.ownerDocument.getSelection().setBaseAndExtent(node,0,node,2);
            node.parentElement.dispatchEvent(new Event('pointerup',{bubbles:true}));
            return marked === revealed && revealed?.coordinates.join(',');
            """, arguments: [:], in: nil, contentWorld: .page)
        #expect(result as? String == "3,3,3,5")
    }
}
