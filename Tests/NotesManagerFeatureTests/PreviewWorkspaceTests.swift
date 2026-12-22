import AppKit
import SwiftUI
import Testing
import WebKit
@testable import NotesContentFeature
@testable import NotesManagerFeature

@Suite @MainActor struct PreviewWorkspaceTests {
    private let editorURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent("HTMLEditor/dist/editor.html")

    private func directory() throws -> URL {
        _ = NSApplication.shared
        let dir = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        return dir
    }

    @Test func splitReorderResizeAndCollapse() throws {
        let files = (0..<5).map { URL(fileURLWithPath: "/\($0).md") }
        var layout = DocumentPreviewLayout()
        let bounds = CGRect(x: 10, y: 10, width: 1480, height: 1000)
        layout.place(files[0], replacing: nil)
        layout.arrange(.two, active: files[0], candidates: [])
        #expect(layout.slots.count == 2 && layout.files.count == 1)
        layout.place(files[1], replacing: files[0])
        #expect(layout.files == Array(files.prefix(2)))
        let split = try #require(layout.geometry(in: bounds, gap: 10).dividers.first)
        layout.resize(split, by: 132)
        let resized = layout.geometry(in: bounds, gap: 10)
        #expect(resized.cells[0].frame.width == 867)
        #expect(resized.cells[1].frame.maxX == bounds.maxX)
        layout.reset(split)
        let first = layout.slots[0].id
        layout.place(files[1], replacing: nil, target: first, adding: true)
        #expect(layout.files == [files[1], files[0]])
        layout.place(files[2], replacing: nil, target: first, edge: .top, adding: true)
        #expect(layout.files == [files[2], files[1], files[0]])
        layout.arrange(.grid, active: files[4], candidates: files)
        #expect(layout.files == [files[2], files[1], files[0], files[4]])
        let grid = layout.geometry(in: bounds, gap: 10)
        #expect(grid.dividers.count == 3)
        #expect(grid.cells.allSatisfy { $0.frame.size == CGSize(width: 735, height: 495) })
        let row = try #require(grid.dividers.first { $0.axis == .vertical })
        layout.resize(row, by: -115)
        #expect(layout.geometry(in: bounds, gap: 10).cells.map(\.frame.height) == [380,610,495,495])
        layout.arrange(.wide, active: files[4], candidates: files)
        let wide = layout.geometry(in: bounds)
        #expect(wide.cells.last?.slot.file == files[4])
        #expect(wide.cells.last?.frame.height == bounds.height)
        layout.arrange(.three, active: files[4], candidates: files)
        #expect(layout.geometry(in: bounds).cells.allSatisfy { $0.frame.height == bounds.height })
        for slot in layout.slots { layout.remove(slot.id) }
        #expect(layout.geometry(in: bounds).cells.isEmpty)
    }

    @Test func originalTurnSurvivesSwitchReorderCloseAndDisjointEdits() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let board = PageWorkspace(editorURL: editorURL)
        defer { board.shutdown() }
        let a = root.appendingPathComponent("A.html"), b = root.appendingPathComponent("B.htm")
        let source = "<p>重复</p>\n<p>重复</p>"
        try Data(("\u{FEFF}" + source.replacingOccurrences(of: "\n", with: "\r\n")).utf8).write(to: a)
        try Data(source.utf8).write(to: b)
        try await board.open(a)
        try await board.setEditMode(true)
        let first = UUID(), second = UUID(), conflict = UUID()
        #expect(try await board.locateSource(for: a, expected: source, range: 13..<15, select: true))
        let aTurn = try await board.captureScriptSelection(scope: .selection, owner: first, keepForTurn: true)
        let other = try await board.captureScriptSelection(scope: .selection, owner: conflict, keepForTurn: true)
        #expect(aTurn.text == "重复")
        #expect(try await board.locateSource(for: a, expected: source, range: 3..<5, select: true))
        let earlier = try await board.captureScriptSelection(scope: .selection, owner: second, keepForTurn: true)
        try await board.open(b, addingPreview: true)
        #expect(board.previews.files == [a,b])
        let bOwner = UUID()
        #expect(try await board.locateSource(for: b, expected: source, range: 3..<5, select: true))
        let bTurn = try await board.captureScriptSelection(scope: .selection, owner: bOwner, keepForTurn: true)
        try await board.setEditMode(false)
        #expect(board.previews.files.count == 2 && !board.editMode)
        try await board.showPreview(b, in: board.previews.slots[0].id)
        #expect(board.previews.files == [b,a])
        try await board.closePreview(board.previews.slots[1].id)
        try await board.close(a)
        #expect(board.documents.map(\.file) == [b])
        await #expect(throws: (any Error).self) {
            try await board.replaceScriptSelection(token: aTurn.token, text: "错误", owner: bOwner)
        }
        try await board.replaceScriptSelection(token: earlier.token, text: "新增🧭文字", owner: second)
        try await board.replaceScriptSelection(token: aTurn.token, text: "第二段", owner: first)
        #expect(board.document?.file == b)
        #expect(board.documents.map(\.file) == [b])
        let written = try Data(contentsOf: a)
        #expect(written == Data("\u{FEFF}<p>新增🧭文字</p>\r\n<p>第二段</p>".utf8))
        #expect(try await board.activeDocumentSnapshot()?.text == source)
        await #expect(throws: (any Error).self) {
            try await board.replaceScriptSelection(token: other.token, text: "过时", owner: conflict)
        }
        await #expect(throws: (any Error).self) {
            try await board.replaceScriptSelection(token: aTurn.token, text: "重放", owner: first)
        }
        try await board.replaceScriptSelection(token: bTurn.token, text: "新文档", owner: bOwner)
        #expect(try await board.activeDocumentSnapshot()?.text == "<p>新文档</p>\n<p>重复</p>")
        try await board.ensureCurrentFileSaved()
        #expect(try String(contentsOf: b, encoding: .utf8) == "<p>新文档</p>\n<p>重复</p>")
    }

    @Test func releaseAndExternalChangesCannotRetargetTurn() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let board = PageWorkspace(editorURL: editorURL)
        defer { board.shutdown() }
        let a = root.appendingPathComponent("A.htm"), b = root.appendingPathComponent("B.htm")
        for file in [a,b] { try Data("<b>same</b>".utf8).write(to: file) }
        try await board.open(a)
        let owner = UUID(), cancelled = UUID()
        let edit = try await board.captureScriptSelection(scope: .document, owner: owner, keepForTurn: true)
        let unused = try await board.captureScriptSelection(scope: .document, owner: cancelled, keepForTurn: true)
        board.invalidateScriptSelection(owner: cancelled)
        try await board.open(b)
        try Data("新的磁盘版本".utf8).write(to: a)
        for (turn, id) in [(unused, cancelled), (edit, owner)] {
            await #expect(throws: (any Error).self) {
                try await board.replaceScriptSelection(token: turn.token, text: "错误覆盖", owner: id)
            }
        }
        #expect(try String(contentsOf: a, encoding: .utf8) == "新的磁盘版本")
        #expect(try await board.activeDocumentSnapshot()?.text == "<b>same</b>")
    }
}

extension PreviewWorkspaceTests {
    private func host(_ board: PageWorkspace, drag: PreviewDrag, size: CGSize) -> NSPanel {
        let panel = NSPanel(contentRect: CGRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        let view = NSHostingView(rootView: PreviewBoard(workspace: board, drag: drag, visible: true,
            open: { _ in }, failure: { Issue.record("Preview failure: \($0)") }))
        panel.contentView = view
        panel.setContentSize(size)
        panel.center()
        panel.orderFront(nil)
        view.layoutSubtreeIfNeeded()
        panel.displayIfNeeded()
        return panel
    }

    private func waitFor(_ view: WKWebView, _ condition: String, tries: Int = 65) async throws {
        for _ in 0..<tries {
            if (try? await view.evaluateJavaScript(condition)) as? Bool == true { return }
            try await Task.sleep(for: .milliseconds(55))
        }
        let report = try? await view.evaluateJavaScript("""
            JSON.stringify({size: [innerWidth, innerHeight], flags: document.documentElement.getAttributeNames(),
            title:document.title, body: document.body.className,
            source: document.querySelector('#source,.layout .editor')?.getBoundingClientRect(),
            preview: document.querySelector('#preview,.layout .preview')?.getBoundingClientRect(),
            text: document.body.innerText.slice(0,120),
            cm:[document.visibilityState,document.querySelector('.preview-match')?.getBoundingClientRect().y,
                document.querySelector('.cm-scroller')?.scrollTop,document.querySelector('.cm-scroller')?.scrollHeight,
                document.querySelector('.cm-scroller')?.offsetHeight,document.querySelector('.preview-match')?.textContent],
            md:[window.ctx?.view.getScrollTop(),window.ctx?.editor.getEditor()?.getScrollTop(),
                window.ctx?.editor.getEditor()?.getVisibleRanges(),document.querySelector('.view-lines')?.innerText.slice(0,90),
                window.ctx?.editor.getEditor()?.getModel().getAllDecorations().filter(d=>d.options.inlineClassName==='pageweave-preview-match').map(d=>d.range),
                window.ctx?.view.getViewDom()?.innerText.slice(0,90)]})
            """)
        throw NSError(domain: "PageWeaveTests", code: 1, userInfo: [NSLocalizedDescriptionKey:
            "Timed out: \(condition)\n\(report ?? "")"])
    }

    @Test func webKitSharesOneSourceAndKeepsReadingPositions() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let board = PageWorkspace(editorURL: editorURL)
        defer { board.shutdown() }
        let size = CGSize(width: 1440, height: 680)
        let a = root.appendingPathComponent("A.html"), b = root.appendingPathComponent("B.htm")
        for file in [a,b] {
            let html = (1...300).map { "<p>\(file.lastPathComponent) 第 \($0) 段</p>" }.joined(separator: "\n")
            try Data(html.utf8).write(to: file)
            try await board.open(file, addingPreview: true)
        }
        let drag = PreviewDrag()
        let panel = host(board, drag: drag, size: size)
        defer { panel.orderOut(nil); panel.contentView = nil }
        let first = try #require(board.webView(for: a))
        let second = try #require(board.webView(for: b))
        let frame = "document.querySelector('iframe').contentDocument"
        for view in [first, second] {
            try await waitFor(view, "document.documentElement.hasAttribute('data-pw-board') && \(frame)?.body?.children.length === 300")
        }
        _ = try await first.evaluateJavaScript("\(frame).defaultView.scrollTo(0, 3500)")
        _ = try await second.evaluateJavaScript("\(frame).defaultView.scrollTo(0, 700)")
        try await board.setEditMode(true)
        try await waitFor(second, "document.documentElement.hasAttribute('data-pw-split')")
        let frames = PreviewFrames(size: size, layout: board.previews, split: true, sourceWidth: nil)
        let code = try #require(frames.sourceBody)
        let expected = PreviewFrames.body(frames.board.cells[1])
        let boxes = try await second.evaluateJavaScript("""
            ['#preview', '#source'].flatMap(q=>{const r=document.querySelector(q).getBoundingClientRect();return [r.x,r.y,r.width,r.height]})
            """) as? [Double]
        let values = [expected.minX,expected.minY,expected.width,expected.height,code.minX,code.minY,code.width,code.height].map { Double($0) }
        #expect(boxes == values)
        #expect(first.frame == PreviewFrames.body(frames.board.cells[0]))
        #expect(second.frame == frames.bounds)
        let canvas = try #require(drag.canvas)
        let firstRect = PreviewFrames.body(frames.board.cells[0])
        let location = CGPoint(x: firstRect.midX, y: firstRect.minY + 100)
        let screen = canvas.convert(location, to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try #require(NSEvent.mouseEvent(with: type, location: screen, modifierFlags: [], timestamp: 0,
                                                       windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            NSApplication.shared.sendEvent(event)
        }
        try await waitFor(first, "document.documentElement.hasAttribute('data-pw-split') && document.querySelector('.cm-scroller').scrollTop > 500")
        try await waitFor(first, "document.querySelector('.preview-match')?.getBoundingClientRect().top > 34 && document.querySelector('.preview-match').getBoundingClientRect().bottom < innerHeight")
        #expect(try await first.evaluateJavaScript("!document.elementFromPoint(innerWidth-95, 52)?.closest('.cm-gap')") as? Bool == true)
        #expect(board.document?.file == a)
        #expect(try await first.evaluateJavaScript("document.querySelector('.preview-match')?.textContent?.startsWith('A.html')") as? Bool == true)
        #expect(try await second.evaluateJavaScript("document.querySelector('#source').offsetWidth") as? Int == 0)
        #expect(try await first.evaluateJavaScript("\(frame).defaultView.scrollY") as? Int == 3500)
        #expect(try await second.evaluateJavaScript("\(frame).defaultView.scrollY") as? Int == 700)
        let token = UUID()
        let edit = try await board.captureScriptSelection(scope: .document, owner: token)
        try await board.replaceScriptSelection(token: edit.token, text: edit.text.replacingOccurrences(of: "第 3 段", with: "已修改"), owner: token)
        try await waitFor(first, "\(frame).querySelector('p:nth-child(3)').textContent.includes('已修改')")
        #expect(try await second.evaluateJavaScript("\(frame).querySelector('p:nth-child(3)').textContent") as? String == "B.htm 第 3 段")
        try await board.setEditMode(false)
        try await waitFor(first, "document.body.className==='preview' && !document.documentElement.hasAttribute('data-pw-split')")
        #expect(board.previews.files == [a,b])
        #expect(try await first.evaluateJavaScript("\(frame).defaultView.scrollY") as? Int == 3500)
        #expect(try await second.evaluateJavaScript("\(frame).defaultView.scrollY") as? Int == 700)
        let destination = drag.destination(file: b, location: location, cells: frames.board.cells)
        #expect(destination?.edge == nil && destination?.slot == frames.board.cells[0].id)
        let third = root.appendingPathComponent("C.md")
        let split = drag.destination(file: third, location: location, cells: frames.board.cells)
        #expect(split?.edge == .top)
    }
}

extension PreviewWorkspaceTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["PAGEWEAVE_TEST_RUNTIME"] != nil))
    func mixedRenderersAndBackgroundMarkdownSelection() async throws {
        let env = ProcessInfo.processInfo.environment
        let runtime = URL(fileURLWithPath: try #require(env["PAGEWEAVE_TEST_RUNTIME"]))
        try #require(env["MDAI_PROFILE"]?.hasPrefix("/") == true)
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let primary = NotesContentController(runtime: runtime)
        let board = PageWorkspace(editorURL: editorURL, primary: primary)
        defer { board.shutdown() }
        let drag = PreviewDrag()
        let panel = host(board, drag: drag, size: CGSize(width: 1850, height: 800))
        defer { panel.orderOut(nil); panel.contentView = nil }
        let a = root.appendingPathComponent("A.md")
        let b = root.appendingPathComponent("B.md")
        let c = root.appendingPathComponent("C.html")
        let source = "# 研究笔记\n\n" + (1...220).map { "这是第 \($0) 段，含有重复的样例文字。\n\n" }.joined()
        try Data(source.utf8).write(to: a)
        try Data(("# 参考文档\n\n" + source).utf8).write(to: b)
        try Data("<article><p>网页预览</p></article>".utf8).write(to: c)
        try await board.open(a)
        try await board.setEditMode(true)
        try await board.open(b, addingPreview: true)
        try await board.open(c, addingPreview: true)
        #expect(board.previews.files == [a,b,c])
        let first = try #require(board.webView(for: a))
        let second = try #require(board.webView(for: b))
        let html = try #require(board.webView(for: c))
        #expect(first !== second)
        let dom = "window.ctx.view.getViewDom()"
        for view in [first,second] {
            try await waitFor(view, "\(dom)?.querySelectorAll('p').length === 220 && !window.ctx.store.state.showEditor")
        }
        try await waitFor(html, "document.documentElement.hasAttribute('data-pw-split')")
        _ = try await second.callAsyncJavaScript("""
            await window.ctx.action.getActionHandler('layout.show-floating-editor')({line: 1});
            return true;
            """, arguments: [:], in: nil, contentWorld: .page)
        #expect(try await second.evaluateJavaScript("document.querySelector('.floating-editor-active') === null") as? Bool == true)
        _ = try await first.evaluateJavaScript("\(dom).querySelectorAll('p')[105].scrollIntoView({block:'center'})")
        _ = try await second.evaluateJavaScript("\(dom).querySelectorAll('p')[35].scrollIntoView({block:'center'})")
        try await waitFor(first, "window.ctx.view.getScrollTop() > 1500")
        let y1 = try #require(try await first.evaluateJavaScript("window.ctx.view.getScrollTop()") as? Double)
        let y2 = try #require(try await second.evaluateJavaScript("window.ctx.view.getScrollTop()") as? Double)
        let y = try #require(try await first.evaluateJavaScript("\(dom).querySelectorAll('p')[105].getBoundingClientRect().top") as? Double)
        try await board.activatePreview(a, point: CGPoint(x: 75, y: y + 9))
        try await waitFor(first, "document.documentElement.hasAttribute('data-pw-split') && window.ctx.editor.getEditor().getScrollTop()>1000")
        try await waitFor(first, "Array.from(document.querySelectorAll('.pageweave-preview-match')).some(e=>e.innerText.includes('106'))")
        #expect(try await first.evaluateJavaScript("window.ctx.view.getScrollTop()") as? Double == y1)
        #expect(try await second.evaluateJavaScript("window.ctx.view.getScrollTop()") as? Double == y2)
        #expect(try await html.evaluateJavaScript("document.querySelector('#source').offsetWidth") as? Int == 0)
        #expect(try await board.activeDocumentSnapshot()?.selection == nil)

        let aScope = UUID(), bScope = UUID()
        let marker = (source as NSString).range(of: "第 106 段")
        #expect(try await board.locateSource(for: a, expected: source,
                                            range: marker.location..<(marker.location + marker.length), select: true))
        let target = try await board.captureScriptSelection(scope: .selection, owner: aScope, keepForTurn: true)
        #expect(target.text == "第 106 段")
        _ = try await first.evaluateJavaScript("""
            (()=>{const ctx=window.ctx, monaco=ctx.editor.getMonaco(), e=ctx.editor.getEditor();
              e.executeEdits('test', [{range:new monaco.Range(1,1,1,1),text:'新增🧭前缀\\n\\n'}]);})()
            """)
        try await waitFor(first, "\(dom).innerText.includes('新增')")
        #expect(try await second.evaluateJavaScript("\(dom).innerText.includes('新增')") as? Bool == false)
        try await board.activatePreview(b)
        let editB = try await board.captureScriptSelection(scope: .document, owner: bScope, keepForTurn: true)
        let library = NotesLibrary(fileURL: root.appendingPathComponent("legacy.json"))
        await library.openWorkspace(root)
        let version = try await WorkspaceFileRequest("workspace_read", ["path": "A.md"])
            .perform(id: library.workspaceID, library: library, editor: board)
        _ = try await WorkspaceFileRequest("workspace_edit", ["path":"A.md", "version":try #require(version["version"] as? String),
                                                             "oldText":"研究笔记", "newText":"工作目录修改标题"])
            .perform(id: library.workspaceID, library: library, editor: board)
        #expect(board.document?.file == b && board.previews.files == [a,b,c])
        try await waitFor(first, "\(dom).innerText.includes('工作目录修改标题')")
        try await board.setEditMode(false)
        try await board.close(a)
        try await board.replaceScriptSelection(token: target.token, text: "确切位置", owner: aScope)
        let final = try String(contentsOf: a, encoding: .utf8)
        #expect(final == "新增🧭前缀\n\n" + source.replacingOccurrences(of: "第 106 段", with: "确切位置")
            .replacingOccurrences(of: "研究笔记", with: "工作目录修改标题"))
        #expect(board.document?.file == b && board.previews.files == [b,c])
        #expect(try await board.activeDocumentSnapshot()?.text == editB.text)
        try await board.activatePreview(c)
        try await board.replaceScriptSelection(token: editB.token, text: "# B 的新内容\n", owner: bScope)
        try await waitFor(second, "\(dom).innerText.includes('B 的新内容')")
        #expect(try String(contentsOf: b, encoding: .utf8) == "# B 的新内容\n")
        #expect(board.document?.file == c)
        #expect(try await board.activeDocumentSnapshot()?.text == "<article><p>网页预览</p></article>")
    }
}

extension PreviewWorkspaceTests {
    private func mouse(_ canvas: PreviewCanvasView, from point: CGPoint, to end: CGPoint? = nil) async throws {
        let window = try #require(canvas.window)
        func event(_ type: NSEvent.EventType, _ p: CGPoint) throws {
            let location = canvas.convert(p, to: nil)
            let event = try #require(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                                                       timestamp: ProcessInfo.processInfo.systemUptime,
                                                       windowNumber: window.windowNumber, context: nil,
                                                       eventNumber: 1, clickCount: 1, pressure: 1))
            NSApplication.shared.sendEvent(event)
        }
        try event(.leftMouseDown, point)
        if let end {
            for i in 1...6 {
                let fraction = CGFloat(i) / 6
                try event(.leftMouseDragged, CGPoint(x: point.x + (end.x - point.x) * fraction,
                                                     y: point.y + (end.y - point.y) * fraction))
                try await Task.sleep(for: .milliseconds(20))
            }
        }
        try event(.leftMouseUp, end ?? point)
        try await Task.sleep(for: .milliseconds(160))
    }

    @Test func nativeHeadersAndSplittersReceiveDragsOverWebKit() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let board = PageWorkspace(editorURL: editorURL)
        defer { board.shutdown() }
        let size = CGSize(width: 1280, height: 640)
        let a = root.appendingPathComponent("A.html"), b = root.appendingPathComponent("B.htm")
        for file in [a,b] {
            try Data("<h1>\(file.lastPathComponent)</h1><p>预览内容</p>".utf8).write(to: file)
            try await board.open(file, addingPreview: true)
        }
        try await board.setEditMode(true)
        let drag = PreviewDrag()
        let panel = host(board, drag: drag, size: size)
        defer { panel.orderOut(nil); panel.contentView = nil }
        let second = try #require(board.webView(for: b))
        try await waitFor(second, "document.documentElement.hasAttribute('data-pw-split')")
        for _ in 0..<40 where drag.canvas?.window == nil { try await Task.sleep(for: .milliseconds(40)) }
        let canvas = try #require(drag.canvas)
        let frames = PreviewFrames(size: size, layout: board.previews, split: true, sourceWidth: nil)
        let divider = try #require(frames.board.dividers.first)
        let before = canvas.cells[0].frame.width
        let x = divider.frame.midX
        try await mouse(canvas, from: CGPoint(x: x, y: 350), to: CGPoint(x: x + 70, y: 350))
        #expect(abs(canvas.cells[0].frame.width - before - 70) < 2)
        let code = try #require(frames.source)
        try await mouse(canvas, from: CGPoint(x: code.minX - 2, y: 250), to: CGPoint(x: code.minX - 82, y: 250))
        let width = try #require(try await second.evaluateJavaScript("document.querySelector('#source').offsetWidth") as? Int)
        #expect(abs(CGFloat(width) - (code.width + 79)) < 2)
        let left = canvas.cells[0].frame, right = canvas.cells[1].frame
        try await mouse(canvas, from: CGPoint(x: left.minX + 56, y: left.minY + 16))
        #expect(board.document?.file == a)
        try await mouse(canvas, from: CGPoint(x: left.minX + 56, y: left.minY + 16),
                        to: CGPoint(x: right.midX, y: right.midY))
        #expect(board.previews.files == [b, a])
        try await mouse(canvas, from: CGPoint(x: right.maxX - 16, y: right.minY + 16))
        #expect(board.previews.files == [b])
        #expect(board.documents.map(\.file) == [a,b])
    }
}

extension PreviewWorkspaceTests {
    private func snapshot(_ host: NSView, _ name: String) throws {
        guard let path = ProcessInfo.processInfo.environment["PAGEWEAVE_SNAPSHOT_DIR"] else { return }
        let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: URL(fileURLWithPath: path).appendingPathComponent(name + ".png"))
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["MDAI_PROFILE"] != nil))
    func dragFromNativeTabStripAndResizeGrid() async throws {
        let root = try directory()
        defer { try? FileManager.default.removeItem(at: root) }
        let board = PageWorkspace(editorURL: editorURL)
        defer { board.shutdown() }
        let suite = "PageWeave.TabTests." + UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let group = WorkspaceGroup(defaults: defaults, dataURL: root.appendingPathComponent("legacy.json"))
        await group.load()
        let titles = ["听觉注意力笔记", "网页实验记录", "任务清单", "数据集说明"]
        let files = titles.map { root.appendingPathComponent($0 + ".html") }
        for (index, file) in files.enumerated() {
            let html = "<style>body{font:16px/1.7 -apple-system;padding:16px}h1{font-size:23px}</style>\n" +
                "<h1>\(titles[index])</h1>\n<p>同时阅读多份资料，正文与选区分别保留。</p>"
            try Data(html.utf8).write(to: file)
            try await board.open(file)
        }
        try await group.add(root)
        let size = CGSize(width: 1840, height: 780)
        let panel = NSPanel(contentRect: CGRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        let host = NSHostingView(rootView: NotesManagerView(workspace: board, group: group))
        panel.contentView = host
        panel.setContentSize(size)
        panel.center()
        panel.orderFront(nil)
        defer { panel.orderOut(nil); panel.contentView = nil }
        host.layoutSubtreeIfNeeded()
        panel.displayIfNeeded()
        let web = try #require(board.webView)
        for _ in 0..<40 where web.window == nil { try await Task.sleep(for: .milliseconds(45)) }
        let canvas = try #require(web.superview as? PreviewCanvasView)
        try await Task.sleep(for: .milliseconds(250))
        try snapshot(host, "tab-strip")
        let firstTab = CGPoint(x: 30, y: -22)
        let right = CGPoint(x: canvas.bounds.width * 0.86, y: 210)
        try await mouse(canvas, from: firstTab, to: right)
        #expect(board.previews.files == [files[3],files[0]])
        try await board.setEditMode(true)
        for slot in board.previews.slots { try await board.closePreview(slot.id) }
        try await Task.sleep(for: .milliseconds(200))
        #expect(board.documents.map(\.file) == files && board.document == nil)
        try #require(canvas.cells.count == 1 && canvas.cells.first?.slot.file == nil)
        try await mouse(canvas, from: firstTab, to: right)
        #expect(board.previews.files == [files[0]] && board.document?.file == files[0])
        #expect(board.editMode)
        let reopened = try #require(board.webView)
        try await waitFor(reopened, "document.documentElement.hasAttribute('data-pw-split')")
        try await board.arrange(.grid)
        try await Task.sleep(for: .milliseconds(240))
        try snapshot(host, "grid")
        try #require(canvas.cells.count == 4)
        let top = canvas.cells[0].frame
        let y = top.maxY + 5
        try await mouse(canvas, from: CGPoint(x: top.midX, y: y), to: CGPoint(x: top.midX, y: y - 50))
        #expect(abs(canvas.cells[0].frame.height - top.height + 50) < 2)
        #expect(canvas.cells[2].frame.height == top.height)
        let filesBefore = board.previews.files
        try await board.setEditMode(false)
        panel.setContentSize(CGSize(width: 960, height: 600))
        try await Task.sleep(for: .milliseconds(240))
        try snapshot(host, "narrow")
        #expect(board.previews.files == filesBefore && board.previews.preset == .grid)
        #expect(canvas.cells.allSatisfy { canvas.bounds.contains($0.frame) })
    }
}

extension PreviewWorkspaceTests {
    @Test func bothConversationsFinishAfterClosingLastExternalTab() async throws {
        let f = try SidebarFixture()
        defer { f.editor.shutdown(); f.cleanup() }
        try await f.start()
        let turns = AgentEditTurns()
        let external = f.base.appendingPathComponent("外部原件.html")
        let source = "<p>重复</p>\n<p>重复</p>"
        try Data(source.utf8).write(to: external)
        try #require(f.group.owner(of: external) == nil)
        try await f.editor.open(external)
        try #require(try await f.editor.locateSource(for: external, expected: source, range: 3..<5, select: true))
        let a = try await turns.capture(.selection, editor: f.editor, group: f.group)
        try #require(try await f.editor.locateSource(for: external, expected: source, range: 13..<15, select: true))
        let b = try await turns.capture(.selection, editor: f.editor, group: f.group)
        try await f.editor.close(external)
        #expect(f.editor.documents.isEmpty && f.editor.previews.files.isEmpty && f.editor.document == nil)
        #expect(f.editor.webView(for: external) != nil)
        let first = Task { @MainActor in
            try await turns.replace(a.token, text: "第一处🧭", editor: f.editor, group: f.group)
        }
        let second = Task { @MainActor in
            try await turns.replace(b.token, text: "第二处", editor: f.editor, group: f.group)
        }
        try await first.value
        try await second.value
        #expect(try String(contentsOf: external, encoding: .utf8) == "<p>第一处🧭</p>\n<p>第二处</p>")
        for _ in 0..<40 where f.editor.webView(for: external) != nil {
            try await Task.sleep(for: .milliseconds(25))
        }
        #expect(f.editor.documents.isEmpty && f.editor.webView(for: external) == nil)
        await #expect(throws: (any Error).self) {
            _ = try await f.tool("workspace_read", ["workspace":f.left,"path":"../外部原件.html"])
        }
    }

    @Test func unopenedFilesAndRevokedTurn() async throws {
        let f = try SidebarFixture()
        defer { f.editor.shutdown(); f.cleanup() }
        try await f.start()
        for name in ["README.md", "EEG 报告.html"] {
            let file = f.a.appendingPathComponent(name)
            let args: [String:Any] = ["workspace": f.left, "path": name]
            let before = try await f.tool("workspace_read", args)
            var edit = args
            edit["oldText"] = "正文"
            edit["newText"] = "从未打开的文件"
            edit["version"] = try #require(before["version"] as? String)
            _ = try await f.tool("workspace_edit", edit)
            #expect(try String(contentsOf: file, encoding: .utf8) == "Projects 从未打开的文件不会决定分类")
            #expect(f.editor.documents.isEmpty && f.editor.webView(for: file) == nil)
            await #expect(throws: (any Error).self) { _ = try await f.tool("workspace_edit", edit) }
        }
        let turns = AgentEditTurns()
        let html = f.a.appendingPathComponent("EEG 报告.html")
        try await f.editor.open(html)
        let grant = try await turns.capture(.document, editor: f.editor, group: f.group)
        try await f.editor.close(html)
        await f.group.remove(path: f.a.path)
        await #expect(throws: (any Error).self) {
            try await turns.replace(grant.token, text: "授权已撤销", editor: f.editor, group: f.group)
        }
        #expect(try String(contentsOf: html, encoding: .utf8) == grant.text)
    }
}
