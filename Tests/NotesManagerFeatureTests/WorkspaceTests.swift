import AppKit
import SwiftUI
import Testing
@testable import NotesManagerFeature

@Suite @MainActor struct WorkspaceTests {
    @Test func sidebarReplacesRowsWhenSwitchingWorkspaces() async throws {
        let manager = FileManager.default
        let scratch = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: scratch) }
        let first = scratch.appendingPathComponent("First")
        let empty = scratch.appendingPathComponent("Empty")
        let second = scratch.appendingPathComponent("Second")
        for folder in [first, empty, second] {
            try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        }
        try Data("# First".utf8).write(to: first.appendingPathComponent("first.md"))
        try Data("# Second".utf8).write(to: second.appendingPathComponent("second.md"))
        let firstRoot = first.resolvingSymlinksInPath().standardizedFileURL
        let oldAssets = firstRoot.appendingPathComponent("first.assets", isDirectory: true)
        let oldAttachment = oldAssets.appendingPathComponent("figure.png")
        let oldNestedNote = firstRoot.appendingPathComponent("Scripts/Python/README.md")
        try manager.createDirectory(at: oldAssets, withIntermediateDirectories: false)
        try manager.createDirectory(at: oldNestedNote.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("Figure".utf8).write(to: oldAttachment)
        try Data("# Nested".utf8).write(to: oldNestedNote)
        let oldIndex = try WorkspaceFiles.index(firstRoot)
        _ = try await oldIndex.load()
        let oldFolders: [NotesImportScan.Entry] = [
            .folder("first.assets", [.file(oldAttachment)]),
            .folder("Scripts", [.folder("Python", [.file(oldNestedNote)])])
        ]
        _ = try await oldIndex.importScan(NotesImportScan(entries: oldFolders), to: nil)

        let library = NotesLibrary(fileURL: scratch.appendingPathComponent("old.json"))
        let sidebar = NotesFileSidebar(library: library, isVisible: true, selectedCategory: .constant(nil),
            activeFile: nil, importing: false, importFeedback: nil, onOpen: { _ in }, onAdd: { _, _ in },
            onDrop: { _, _ in false }, onWorkspace: { _ in }, onFileAction: { _ in },
            actionsDisabled: false)
        func outline() -> NotesOutline {
            NotesOutline(sidebar: sidebar, categorySameLevelOnly: false, revision: library.revision)
        }
        let coordinator = outline().makeCoordinator()
        let tree = NSOutlineView()
        let column = NSTableColumn(identifier: .init("notes"))
        tree.addTableColumn(column)
        tree.outlineTableColumn = column
        tree.dataSource = coordinator
        tree.delegate = coordinator

        await library.openWorkspace(first)
        let manualCategory = try #require(await library.saveCategory(id: nil, parentID: nil, name: "计划",
            icon: "", colorHex: nil))
        coordinator.update(outline(), tree)
        let shownNames = (0..<tree.numberOfRows).compactMap { index -> String? in
            guard let item = tree.item(atRow: index) else { return nil }
            let cell = coordinator.outlineView(tree, viewFor: column, item: item) as? NSTableCellView
            return cell?.textField?.stringValue
        }
        #expect(Set(shownNames) == ["first.md", "计划"])
        #expect(library.sidebarCategoryChildren[nil] == [manualCategory])
        #expect(library.files.contains { $0.fileURL.path == oldAttachment.path })
        #expect(library.files.contains { $0.fileURL.path == oldNestedNote.path })
        #expect(Set(library.categories.map(\.name)) == ["first.assets", "Scripts", "Python", "计划"])
        #expect(try Data(contentsOf: oldAttachment) == Data("Figure".utf8))
        await library.openWorkspace(empty)
        coordinator.update(outline(), tree)
        #expect(tree.numberOfRows == 0)
        await library.openWorkspace(second)
        coordinator.update(outline(), tree)
        #expect(tree.numberOfRows == 1)
        let row = try #require(tree.item(atRow: 0))
        let cell = coordinator.outlineView(tree, viewFor: column, item: row) as? NSTableCellView
        #expect(cell?.textField?.stringValue == "second.md")
        try manager.removeItem(at: second.appendingPathComponent("second.md"))
        await library.openWorkspace(second)
        coordinator.update(outline(), tree)
        #expect(tree.numberOfRows == 0)
        await library.openWorkspace(first)
        coordinator.update(outline(), tree)
        #expect(tree.numberOfRows == 2)
        await library.openWorkspace(nil)
        coordinator.update(outline(), tree)
        #expect(tree.numberOfRows == 0)
    }

    @Test func discoversRegularWorkspaceFilesAndKeepsTheirIndexedEntries() async throws {
        let manager = FileManager.default
        let scratch = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: scratch) }
        let root = scratch.appendingPathComponent("Workspace")
        let contents = ["report.pdf", "LICENSE", "note.md", "notes.assets/figure.png", "Scripts/Python/README.md",
                        ".DS_Store", ".mdai/internal.txt", ".git/config", "node_modules/module/data.json",
                        "Application.app/Contents/Resources/private.txt"]
        for path in contents {
            let file = root.appendingPathComponent(path)
            try manager.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data(path.utf8).write(to: file)
        }
        try manager.createSymbolicLink(at: root.appendingPathComponent("report-link.pdf"),
                                       withDestinationURL: root.appendingPathComponent("report.pdf"))

        let library = NotesLibrary(fileURL: scratch.appendingPathComponent("old.json"))
        await library.openWorkspace(root)
        #expect(Set(library.files.map(\.name)) == ["report.pdf", "LICENSE", "note.md"])
        #expect(library.categories.isEmpty)
        let reports = try #require(await library.saveCategory(id: nil, parentID: nil, name: "Reports",
            icon: "", colorHex: nil))

        let pdf = try #require(library.files.first { $0.name == "report.pdf" })
        #expect(await library.move(pdf.id, to: reports))
        await library.openWorkspace(root)
        #expect(library.files.count == 3)
        #expect(library.filesByID[pdf.id]?.categoryID == reports)
    }

    @Test func outlineReportsNonAdjacentFilesAndClearsOnSingleSelection() async throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }
        for name in ["A.md", "B.md", "C.html"] {
            try Data(name.utf8).write(to: root.appendingPathComponent(name))
        }
        let library = NotesLibrary(fileURL: root.appendingPathComponent("legacy.json"))
        await library.openWorkspace(root)
        var selection = [UUID]()
        let sidebar = NotesFileSidebar(library: library, isVisible: true, selectedCategory: .constant(nil),
            activeFile: nil, importing: false, importFeedback: nil, onOpen: { _ in Issue.record("意外打开文件") },
            onAdd: { _, _ in }, onDrop: { _, _ in false }, onWorkspace: { _ in }, onFileAction: { _ in },
            actionsDisabled: false, onSelectedFiles: { selection = $0 })
        let outline = NotesOutline(sidebar: sidebar, categorySameLevelOnly: false, revision: library.revision)
        let coordinator = outline.makeCoordinator()
        let tree = NSOutlineView()
        let column = NSTableColumn(identifier: .init("notes"))
        tree.addTableColumn(column)
        tree.outlineTableColumn = column
        tree.allowsMultipleSelection = true
        tree.dataSource = coordinator
        tree.delegate = coordinator
        coordinator.update(outline, tree)
        let rows = try #require(library.sidebarFileChildren[nil])
        try #require(rows.count == 3)
        tree.selectRowIndexes([0, 2], byExtendingSelection: false)
        #expect(selection == [rows[0], rows[2]])
        tree.selectRowIndexes([1], byExtendingSelection: false)
        #expect(selection.isEmpty)
    }

    @Test func sidebarMarqueeSelectsRowsAndCombinesWithExistingSelection() {
        let frame = NSRect(x: 0, y: 0, width: 220, height: 120)
        let scroll = NSScrollView(frame: frame)
        let tree = NSOutlineView(frame: frame)
        tree.headerView = nil
        tree.rowHeight = 24
        let column = NSTableColumn(identifier: .init("notes"))
        column.width = frame.width
        tree.addTableColumn(column)
        tree.outlineTableColumn = column
        let fixture = SidebarRowFixture()
        tree.dataSource = fixture
        scroll.documentView = tree
        tree.reloadData()

        let right = NSPoint(x: 185, y: tree.rect(ofRow: 1).midY)
        let left = NSPoint(x: 30, y: tree.rect(ofRow: 3).midY)
        let initial: IndexSet = [0, 2, 4]
        let replace = NotesMarqueeSelection(anchor: right, initialSelection: initial, modifiers: [])
        #expect(replace.update(to: left, in: tree) == [1, 2, 3])
        replace.finish()

        let extend = NotesMarqueeSelection(anchor: left, initialSelection: initial, modifiers: .shift)
        #expect(extend.update(to: right, in: tree) == [0, 1, 2, 3, 4])
        extend.finish()

        let toggle = NotesMarqueeSelection(anchor: right, initialSelection: initial, modifiers: .command)
        #expect(toggle.update(to: left, in: tree) == [0, 1, 3, 4])
        #expect(toggle.update(to: NSPoint(x: left.x, y: tree.rect(ofRow: 2).midY), in: tree) == [0, 1, 4])
        let viewport = tree.visibleRect
        #expect(toggle.autoscrollDelta(at: NSPoint(x: right.x, y: viewport.minY - 1), in: tree) < 0)
        #expect(toggle.autoscrollDelta(at: NSPoint(x: right.x, y: viewport.midY), in: tree) == 0)
        #expect(toggle.autoscrollDelta(at: NSPoint(x: right.x, y: viewport.maxY + 1), in: tree) > 0)
        toggle.finish()
    }

    @Test func batchTrashValidatesEverySelectedFileBeforeMovingAny() async throws {
        let manager = FileManager.default
        let scratch = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: scratch) }
        let root = scratch.appendingPathComponent("Workspace")
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        let first = root.appendingPathComponent("First.md")
        let second = root.appendingPathComponent("Second.txt")
        try Data("# First".utf8).write(to: first)
        try Data("Second".utf8).write(to: second)

        let library = NotesLibrary(fileURL: scratch.appendingPathComponent("legacy.json"))
        await library.openWorkspace(root)
        let selection = Set(library.files.map(\.id))
        #expect(selection.count == 2)
        try manager.moveItem(at: second, to: scratch.appendingPathComponent("Moved.txt"))
        await library.trash(selection)

        #expect(manager.fileExists(atPath: first.path))
        #expect(Set(library.files.map(\.id)) == selection)
        #expect(library.error?.contains("Second.txt") == true)
    }

    @Test func importsAttachmentsAndRewritesOnlyTheWorkspaceCopy() async throws {
        let manager = FileManager.default
        let scratch = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: scratch) }
        let source = scratch.appendingPathComponent("Original")
        let root = scratch.appendingPathComponent("Workspace")
        for folder in [source, root] { try manager.createDirectory(at: folder, withIntermediateDirectories: true) }
        let original = source.appendingPathComponent("note.md")
        let text = "![图](<图 1.png>)\r\n[原文][pdf]\r\n[pdf]: notes.pdf#page=2\r\n`[示例](code.txt)`"
        try Data(text.utf8).write(to: original)
        for name in ["图 1.png", "notes.pdf", "code.txt"] {
            try Data(name.utf8).write(to: source.appendingPathComponent(name))
        }
        let library = NotesLibrary(fileURL: scratch.appendingPathComponent("old.json"))
        await library.load()
        await library.openWorkspace(root)
        let result = try #require(await library.importEntries([original], to: nil))
        #expect(result.addedFiles == 1)
        #expect(try String(contentsOf: original, encoding: .utf8) == text)
        try manager.removeItem(at: source)
        let moved = scratch.appendingPathComponent("Moved")
        try manager.moveItem(at: root, to: moved)
        let rewritten = try String(contentsOf: moved.appendingPathComponent("note.md"), encoding: .utf8)
        #expect(rewritten == "![图](<note.assets/%E5%9B%BE%201.png>)\r\n[原文][pdf]\r\n[pdf]: note.assets/notes.pdf#page=2\r\n`[示例](code.txt)`")
        let assets = moved.appendingPathComponent("note.assets")
        #expect(try manager.contentsOfDirectory(atPath: assets.path).sorted() == ["notes.pdf", "图 1.png"])
        for name in ["图 1.png", "notes.pdf"] {
            #expect(try String(contentsOf: assets.appendingPathComponent(name), encoding: .utf8) == name)
        }
    }

    @Test func openingLinkedFileCopiesIntoWorkspaceAndReusesIndexedFile() async throws {
        let manager = FileManager.default
        let scratch = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: scratch) }
        let root = scratch.appendingPathComponent("Workspace")
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        let source = scratch.appendingPathComponent("README.md")
        let existing = root.appendingPathComponent("README.md")
        let sourceContent = Data("# Linked project".utf8)
        let existingContent = Data("# Workspace project".utf8)
        try sourceContent.write(to: source)
        try existingContent.write(to: existing)

        let library = NotesLibrary(fileURL: scratch.appendingPathComponent("old.json"))
        await library.openWorkspace(root)
        let copy = try #require(await library.materializeLinkedFile(source))
        let expected = root.resolvingSymlinksInPath().appendingPathComponent("README (2).md")
        #expect(copy.path == expected.path)
        #expect(try Data(contentsOf: copy) == sourceContent)
        #expect(try Data(contentsOf: source) == sourceContent)
        #expect(try Data(contentsOf: existing) == existingContent)
        #expect(Set(library.files.map(\.name)) == ["README.md", "README (2).md"])
        #expect(library.files.contains { $0.fileURL.path == copy.path })

        let revision = library.revision
        let reopened = await library.materializeLinkedFile(copy)
        #expect(reopened == copy)
        #expect(library.revision == revision)
    }

    @Test func importsLinkedMarkdownOnceAndStopsAtWorkspaceNotes() async throws {
        let manager = FileManager.default
        let scratch = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: scratch) }
        let source = scratch.appendingPathComponent("Original")
        let root = scratch.appendingPathComponent("Workspace")
        let methods = source.appendingPathComponent("methods")
        let workingData = root.appendingPathComponent("Local data")
        let externalData = methods.appendingPathComponent("Data set")
        for directory in [workingData, externalData, methods.appendingPathComponent("deep")] {
            try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        }

        let original = source.appendingPathComponent("Summary.md")
        let child = methods.appendingPathComponent("Child.md")
        let leaf = methods.appendingPathComponent("deep/Leaf.md")
        let existing = root.appendingPathComponent("Existing.md")
        let originalText = """
            [Child](methods/Child.md:12,3#details)
            [Child again](methods/./Child.md)
            [Existing](../Workspace/Existing.md#anchor)
            [Local directory](<../Workspace/Local data/>)
            [Missing](missing.md)
            """
        let childText = """
            [Summary](../Summary.md)
            [Leaf](deep/Leaf.md#heading)
            [External directory](<Data set/>)
            ![Plot](plot.png)
            """
        let existingText = "[Outside](../Original/Ignore.md)"
        for (file, text) in [(original, originalText), (child, childText), (leaf, "[Child](../Child.md)"),
                             (existing, existingText), (root.appendingPathComponent("Child.md"), "# Keep this"),
                             (source.appendingPathComponent("Ignore.md"), "# Stop at Existing"),
                             (methods.appendingPathComponent("plot.png"), "plot bytes"),
                             (externalData.appendingPathComponent("data.bin"), "dataset")] {
            try Data(text.utf8).write(to: file)
        }

        let library = NotesLibrary(fileURL: scratch.appendingPathComponent("old.json"))
        await library.openWorkspace(root)
        let result = try #require(await library.importEntries([original], to: nil))
        #expect(result.addedFiles == 3)
        #expect(Set(library.files.map(\.name)) == ["Summary.md", "Child (2).md", "Leaf.md", "Child.md", "Existing.md"])

        let summaryCopy = try String(contentsOf: root.appendingPathComponent("Summary.md"), encoding: .utf8)
        #expect(summaryCopy == """
            [Child](Child%20%282%29.md:12,3#details)
            [Child again](Child%20%282%29.md)
            [Existing](Existing.md#anchor)
            [Local directory](<Local%20data/>)
            [Missing](missing.md)
            """)
        let childCopy = try String(contentsOf: root.appendingPathComponent("Child (2).md"), encoding: .utf8)
        #expect(childCopy.contains("[Summary](Summary.md)"))
        #expect(childCopy.contains("[Leaf](Leaf.md#heading)"))
        let directoryLink = try #require(childCopy.split(separator: "\n").first { $0.hasPrefix("[External directory]") })
        let destination = try #require(directoryLink.split(separator: "<").last?.dropLast(2).removingPercentEncoding)
        let directory = URL(fileURLWithPath: destination, relativeTo: root).resolvingSymlinksInPath()
        #expect(directory.path == externalData.resolvingSymlinksInPath().path)
        #expect(!manager.fileExists(atPath: root.appendingPathComponent("Data set").path))
        #expect(childCopy.contains("![Plot](Child%20%282%29.assets/plot.png)"))
        #expect(try manager.contentsOfDirectory(atPath: root.appendingPathComponent("Child (2).assets").path) == ["plot.png"])
        #expect(try String(contentsOf: root.appendingPathComponent("Leaf.md"), encoding: .utf8) == "[Child](Child%20%282%29.md)")
        #expect(try String(contentsOf: original, encoding: .utf8) == originalText)
        #expect(try String(contentsOf: child, encoding: .utf8) == childText)
        #expect(try String(contentsOf: existing, encoding: .utf8) == existingText)
    }

    @Test func migrationAndDirectoryCopyPreserveIndependentNotes() async throws {
        let manager = FileManager.default
        let scratch = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: scratch) }
        let source = scratch.appendingPathComponent("Original")
        let root = scratch.appendingPathComponent("Workspace")
        for folder in [source, root] { try manager.createDirectory(at: folder, withIntermediateDirectories: true) }
        let original = source.appendingPathComponent("会议.md")
        try Data("# 原件".utf8).write(to: original)
        let library = NotesLibrary(fileURL: scratch.appendingPathComponent("old.json"))
        await library.load()
        let category = try #require(await library.saveCategory(id: nil, parentID: nil, name: "会议",
            icon: "star", colorHex: "#1971C2"))
        let empty = try #require(await library.saveCategory(id: nil, parentID: category, name: "空分类",
            icon: "archivebox", colorHex: nil))
        _ = await library.importEntries([original], to: category)
        await library.migrateLegacy(to: root)
        #expect(library.files.count == 1)
        #expect(library.categoriesByID[empty]?.parentID == category)
        let note = try #require(library.files.first)
        #expect(note.fileURL.deletingLastPathComponent().path == root.resolvingSymlinksInPath().path)
        let renamed = try #require(await library.rename(note.id, to: "周会"))
        try Data("# 修改".utf8).write(to: renamed)
        await library.migrateLegacy(to: root)
        #expect(library.files.map(\.name) == ["周会.md"])
        let result = try #require(await library.importEntries([original], to: category))
        #expect(result.addedFiles == 1)
        let duplicate = try #require(await library.importEntries([original], to: category))
        #expect(duplicate.addedFiles == 1)
        #expect(library.files.contains { $0.name == "会议 (2).md" })
        let created = try #require(await library.createNote(named: "新建", category: category))
        let createdItem = try #require(library.files.first { $0.fileURL == created })
        await library.remove(createdItem.id)
        #expect(library.filesByID[createdItem.id]?.categoryID == nil)
        #expect(manager.fileExists(atPath: created.path))
        #expect(try String(contentsOf: original, encoding: .utf8) == "# 原件")
        let moved = scratch.appendingPathComponent("Other workstation")
        try manager.copyItem(at: root, to: moved)
        let fresh = NotesLibrary(fileURL: scratch.appendingPathComponent("new.json"))
        await fresh.openWorkspace(moved)
        #expect(fresh.files.count == 4)
        #expect(fresh.categoriesByID[category]?.colorHex == "#1971C2")
        #expect(fresh.categoriesByID[empty]?.parentID == category)
        let opened = try #require(fresh.filesByID[note.id]?.fileURL)
        #expect(try String(contentsOf: opened, encoding: .utf8) == "# 修改")
        let backend = Process()
        let project = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        backend.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        backend.arguments = ["node", "-e", """
            const assert = require('node:assert/strict');
            const { readFileSync } = require('node:fs');
            const { openWorkspace } = require(process.argv[1]);
            const workspace = openWorkspace(process.argv[2]);
            const note = workspace.note(process.argv[3]);
            assert.equal(readFileSync(note.path, 'utf8'), '# 修改');
            const category = workspace.snapshot().categories.find(item => item.id === note.categoryId);
            assert.equal(category.color, '#1971C2');
            workspace.saveCategory({ parentId: category.id, name: '桌面端新增' });
            workspace.close();
            """, project.appendingPathComponent("Desktop/workspace-library.cjs").path,
            moved.path, note.id.uuidString]
        try backend.run()
        backend.waitUntilExit()
        try #require(backend.terminationStatus == 0)
        await fresh.openWorkspace(moved)
        #expect(fresh.categories.contains { $0.name == "桌面端新增" && $0.parentID == category })
        try manager.removeItem(at: opened)
        try Data("# 外部添加".utf8).write(to: moved.appendingPathComponent("外部.md"))
        await fresh.openWorkspace(moved)
        #expect(fresh.filesByID[note.id] == nil)
        #expect(fresh.files.contains { $0.name == "外部.md" })
        await library.openWorkspace(nil)
        #expect(library.files.first?.fileURL.path == original.resolvingSymlinksInPath().path)
    }
}

private final class SidebarRowFixture: NSObject, NSOutlineViewDataSource {
    private let rows = (0..<20).map { _ in NSObject() }

    func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
        item == nil ? rows.count : 0
    }

    func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
        rows[index]
    }

    func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool {
        false
    }
}
