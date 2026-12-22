import AppKit
@testable import NotesManagerFeature
import HTMLEditorKit
@testable import NotesContentFeature
import Testing
import WebKit

@Suite @MainActor struct HTMLDocumentTests {
    @Test func independentTabsAndSidebar() async throws {
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let editor = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("HTMLEditor/dist/editor.html")
        let workspace = PageWorkspace(editorURL: editor)
        let a = root.appendingPathComponent("A.html")
        let b = root.appendingPathComponent("B.htm")
        for file in [a,b] { try Data("<b>Old</b>".utf8).write(to: file) }
        let owner = UUID()
        try await workspace.open(a)
        try await workspace.setEditMode(true)
        let edit = try await workspace.captureScriptSelection(scope: .document, owner: owner)
        try await workspace.replaceScriptSelection(token: edit.token, text: "<b>New</b>", owner: owner)
        #expect(try await workspace.activeDocumentSnapshot()?.text == "<b>New</b>")
        let stale = try await workspace.captureScriptSelection(scope: .document, owner: owner)
        try await workspace.open(b)
        #expect(workspace.editMode && workspace.documents.count == 2)
        let unopened = root.appendingPathComponent("C.md")
        try Data("unopened".utf8).write(to: unopened)
        let selected = [unopened, b]
        let refs = try await OpenDocumentReferences.read(ids: [], editor: workspace, root: root, sidebar: selected)
        let side = try await OpenDocumentReferences.read(ids: selected.map(OpenDocumentReferences.id),
                                                         editor: workspace, root: root, sidebar: selected)
        #expect(Set(side.compactMap { $0["text"] }) == ["unopened", "<b>Old</b>"])
        #expect(workspace.documents.count == 2)
        await #expect(throws: (any Error).self) {
            _ = try await OpenDocumentReferences.read(ids: [OpenDocumentReferences.id(unopened)], editor: workspace, root: root)
        }
        #expect(refs.count == 2 && refs.allSatisfy { $0["text"] == nil })
        let picked = try await OpenDocumentReferences.read(ids: refs.compactMap { $0["id"] }, editor: workspace, root: root)
        #expect(picked.map { $0["text"] } == ["<b>New</b>", "<b>Old</b>"])
        #expect(workspace.document?.file == b)
        await #expect(throws: (any Error).self) {
            _ = try await OpenDocumentReferences.read(ids: ["not-open"], editor: workspace, root: root)
        }
        #expect(try String(contentsOf: a, encoding: .utf8) == "<b>New</b>")
        #expect(try await workspace.activeDocumentSnapshot()?.text == "<b>Old</b>")
        try await workspace.close(b)
        #expect(workspace.document?.file == a)
        await #expect(throws: (any Error).self) {
            try await workspace.replaceScriptSelection(token: stale.token, text: "wrong", owner: owner)
        }
        try await workspace.close(a)
        #expect(workspace.documents.isEmpty)
        #expect(NotesContentController.shared.webView == nil)
    }

    @Test func previewScrollsToRepeatedTextWithoutSidebar() async throws {
        _ = NSApplication.shared
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".html")
        defer { try? FileManager.default.removeItem(at: file) }
        let source = String(repeating: "<p>重复</p>\n", count: 300) + "<p>重复<b>文字</b></p>"
        try Data(source.utf8).write(to: file)
        let editor = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("HTMLEditor/dist/editor.html")
        let page = try await HTMLDocument(file: file, editorURL: editor)
        let panel = NSPanel(contentRect: page.webView.frame, styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.contentView = page.webView
        panel.setContentSize(NSSize(width: 520, height: 240))
        panel.center()
        panel.orderBack(nil)
        defer { panel.orderOut(nil) }
        try await page.layout(source: false, split: true)
        try await Task.sleep(for: .milliseconds(300))
        _ = try await page.webView.evaluateJavaScript("""
            (() => {
                const doc = document.querySelector('iframe').contentDocument;
                const node = doc.querySelector('p:last-child').firstChild;
                doc.getSelection().setBaseAndExtent(node, 0, node, 2);
            })()
            """)
        var revealed = false
        for _ in 0..<25 {
            try await Task.sleep(for: .milliseconds(100))
            revealed = try await page.webView.evaluateJavaScript("""
                document.querySelector('.cm-scroller').scrollTop > 1000 &&
                document.querySelector('.preview-match')?.textContent === '重复'
                """) as? Bool == true
            if revealed { break }
        }
        #expect(revealed)
        let target = try await page.capture(scope: "selection", owner: nil)
        #expect((target["position"] as? [String: Any])?["line"] as? Int == 301)
        _ = try await page.webView.evaluateJavaScript("""
            (() => {
                const doc = document.querySelector('iframe').contentDocument;
                const p = doc.querySelector('p:last-child');
                doc.getSelection().setBaseAndExtent(p.firstChild, 0, p.lastChild.firstChild, 2);
            })()
            """)
        let cross = try await page.snapshot()
        #expect(cross?["previewUnmapped"] as? Bool == true)
        #expect(cross?["editableSelection"] as? Bool == false)
        let highlight = try await page.webView.evaluateJavaScript(
            "Array.from(document.querySelectorAll('.preview-match')).map(el=>el.textContent).join('')")
        #expect(highlight as? String == "重复<b>文字")
    }

    @Test func standaloneWebKitEditing() async throws {
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = root.appendingPathComponent("页面.HTM")
        let css = root.appendingPathComponent("test.css")
        try Data("h1{color:rgb(31, 62, 93)}".utf8).write(to: css)
        let initial = "\u{FEFF}<!doctype html>\r\n<link rel=stylesheet href='test.css'><h1>重复</h1><p>重复</p><script>document.body.innerHTML='bad'</script>"
        try Data(initial.utf8).write(to: file)
        let editor = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("HTMLEditor/dist/editor.html")
        let page = try await HTMLDocument(file: file, editorURL: editor)
        let owner = UUID()
        try await page.layout(source: false, split: true)
        try await Task.sleep(for: .milliseconds(400))
        let frame = "document.querySelector('iframe').contentDocument"
        let status = try await page.webView.evaluateJavaScript("""
            (() => {
              const doc = \(frame);
              return [typeof window.ctx, document.querySelectorAll('.cm-editor').length.toString(),
                      doc?.body?.innerText, doc?.querySelector('h1') && doc.defaultView.getComputedStyle(doc.querySelector('h1')).color,
                      doc?.querySelectorAll('script').length.toString()].join('|')
            })()
            """) as? String
        #expect(status?.hasPrefix("undefined|1|") == true)
        #expect(status?.hasSuffix("|rgb(31, 62, 93)|0") == true)
        let whole = try await page.capture(scope: "document", owner: owner)
        let text = try #require(whole["text"] as? String)
        #expect(text.contains("<script>"))
        let token = try #require(whole["token"] as? String)
        try await page.replace(owner: owner, token: token, text: text.replacingOccurrences(of: "<h1>重复", with: "<h1>新标题"))
        await #expect(throws: (any Error).self) { try await page.replace(owner: owner, token: token, text: "bad") }
        #expect(try Data(contentsOf: file) == Data(initial.utf8))
        let snapshot = try await page.snapshot()
        #expect((snapshot?["text"] as? String)?.contains("新标题") == true)
        #expect(try await page.webView.evaluateJavaScript("\(frame).querySelector('h1').textContent") as? String == "新标题")
        _ = try await page.webView.evaluateJavaScript("""
            (() => {
              const doc = \(frame);
              const node = doc.querySelector('p').firstChild;
              doc.getSelection().setBaseAndExtent(node,0,node,2);
              node.parentElement.dispatchEvent(new Event('pointerup', {bubbles:true}));
            })()
            """)
        let selected = try await page.snapshot()
        #expect(selected?["selectionSource"] as? String == "preview")
        let marked = try await page.webView.evaluateJavaScript("document.querySelector('.preview-match')?.textContent || ''")
        #expect(marked as? String == "重复")
        let preview = try await page.capture(scope: "selection", owner: owner)
        #expect(preview["text"] as? String == "重复")
        let position = try #require(preview["position"] as? [String: Any])
        #expect(position["line"] as? Int == 2)
        #expect((position["before"] as? String)?.hasSuffix("<p>") == true)
        #expect((position["after"] as? String)?.hasPrefix("</p>") == true)
        try await page.replace(owner: owner, token: try #require(preview["token"] as? String), text: "新段落")
        try await page.save()
        let expected = initial.replacingOccurrences(of: "<h1>重复", with: "<h1>新标题").replacingOccurrences(of: "<p>重复", with: "<p>新段落")
        #expect(try Data(contentsOf: file) == Data(expected.utf8))
        let cursor = try await page.capture(scope: "cursor", owner: owner)
        let stale = try await page.capture(scope: "document", owner: nil)
        try await page.replace(owner: owner, token: try #require(cursor["token"] as? String), text: "！")
        let oldToken = try #require(stale["token"] as? String)
        await #expect(throws: (any Error).self) { try await page.replace(owner: nil, token: oldToken, text: "bad") }
        try Data("外部修改".utf8).write(to: file)
        await #expect(throws: (any Error).self) { try await page.save() }
        #expect(try String(contentsOf: file, encoding: .utf8) == "外部修改")
    }
}
