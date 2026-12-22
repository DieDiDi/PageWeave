import AppKit
import SwiftUI
import Testing
@testable import NotesContentFeature
@testable import NotesManagerFeature

@Suite @MainActor struct OriginalFileTests {
    private let fm = FileManager.default
    private let base = FileManager.default.temporaryDirectory.resolvingSymlinksInPath()
        .appendingPathComponent(UUID().uuidString, isDirectory: true)
    private var root: URL { base.appendingPathComponent("工作目录", isDirectory: true) }
    private var legacy: URL { base.appendingPathComponent("legacy.json") }

    @Test func openDragImportAndRemove() async throws {
        _ = NSApplication.shared
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: base) }
        let file = base.appendingPathComponent("原件.html")
        let content = Data("<p>第一版</p>".utf8)
        try content.write(to: file)
        let library = NotesLibrary(fileURL: legacy)
        await library.openWorkspace(root)
        let assets = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("HTMLEditor/dist/editor.html")
        let editor = PageWorkspace(editorURL: assets)
        try await editor.openOriginal(file, category: nil, library: library)
        #expect(editor.document?.file == file)
        let entry = try #require(library.sidebarEntry(for: file))
        #expect(entry.isShortcut)
        #expect(!fm.fileExists(atPath: root.appendingPathComponent(entry.name).path))
        let group = try #require(await library.saveCategory(id: nil, parentID: nil, name: "参考", icon: "folder", colorHex: nil))
        let selection = NotesSelection(files: [entry.id])
        #expect(await library.moveSelection(selection, categoryOrder: [], to: .category(group)))
        try await editor.close(file)
        try await editor.openOriginal(file, category: nil, library: library)
        #expect(library.files.count == 1)
        let moved = try #require(library.filesByID[entry.id])
        #expect(moved.categoryID == group)
        let result = try #require(await library.importShortcut(moved))
        #expect(result.addedFiles == 1)
        #expect(editor.document?.file == file)
        try await editor.close(file)
        let copy = try #require(library.files.first { !$0.isShortcut })
        #expect(copy.fileURL == root.appendingPathComponent(entry.name))
        #expect(copy.categoryID == group)
        #expect(try Data(contentsOf: copy.fileURL) == content)
        #expect(await library.dataForPackaging()?.files == [copy])
        try Data("<p>副本</p>".utf8).write(to: copy.fileURL)
        let fresh = NotesLibrary(fileURL: legacy)
        await fresh.openWorkspace(root)
        #expect(fresh.filesByID[entry.id] == moved)
        #expect(Set(fresh.sidebarFileChildren[group] ?? []) == [copy.id, entry.id])
        let both = NotesSelection(files: [entry.id, copy.id])
        #expect(await fresh.moveSelection(both, categoryOrder: [], to: .category(nil)))
        #expect(await fresh.move(entry.id, to: group))
        let category = NotesSelection(categories: [group])
        #expect(await fresh.remove(category, confirmed: fresh.removal(for: category)))
        #expect(fresh.filesByID[entry.id] == entry)
        await fresh.remove(entry.id)
        await fresh.openWorkspace(root)
        #expect(fresh.files.map(\.id) == [copy.id])
        #expect(try Data(contentsOf: file) == content)
        #expect(try String(contentsOf: copy.fileURL, encoding: .utf8) == "<p>副本</p>")
    }

    @Test func missingOriginalAndNestedCopy() async throws {
        let folder = root.appendingPathComponent("子目录", isDirectory: true)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: base) }
        let file = base.appendingPathComponent("示例.md")
        let nested = folder.appendingPathComponent("示例.md")
        let existing = root.appendingPathComponent("示例.md")
        try Data("# 外部".utf8).write(to: file)
        try Data("# 内部".utf8).write(to: existing)
        let library = NotesLibrary(fileURL: legacy)
        await library.openWorkspace(root)
        await library.rememberOriginal(file, to: nil, in: library.workspaceID)
        let entry = try #require(library.sidebarEntry(for: file))
        try fm.moveItem(at: file, to: nested)
        await library.openWorkspace(folder)
        #expect(library.sidebarEntry(for: file) == nil)
        await library.openWorkspace(root)
        #expect(library.sidebarEntry(for: file) == entry)
        #expect(await library.importShortcut(entry) == nil)
        await library.relocate(entry.id, to: nested)
        let repaired = try #require(library.sidebarEntry(for: nested))
        #expect(repaired.id == entry.id)
        #expect(repaired.isShortcut)
        #expect(await library.rename(entry.id, to: "禁止改名") == nil)
        await library.trash([entry.id])
        #expect(fm.fileExists(atPath: nested.path))
        #expect(await library.importShortcut(repaired)?.addedFiles == 1)
        await library.openWorkspace(root)
        #expect(library.sidebarEntry(for: nested) == repaired)
        #expect(try String(contentsOf: existing, encoding: .utf8) == "# 内部")
        #expect(try String(contentsOf: root.appendingPathComponent("示例 (2).md"), encoding: .utf8) == "# 外部")
    }

    @Test func sameNamesAndLegacyMigration() async throws {
        let folder = base.appendingPathComponent("资料", isDirectory: true)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: base) }
        let first = base.appendingPathComponent("索引.md")
        let second = folder.appendingPathComponent("索引.md")
        try Data("# 一".utf8).write(to: first)
        try Data("# 二".utf8).write(to: second)
        let library = NotesLibrary(fileURL: legacy)
        await library.load()
        let group = try #require(await library.saveCategory(id: nil, parentID: nil, name: "项目", icon: "folder", colorHex: nil))
        for file in [first, second] {
            await library.rememberOriginal(file, to: group, in: library.workspaceID)
        }
        try fm.removeItem(at: second)
        await library.migrateLegacy(to: root)
        #expect(library.workspace == root)
        #expect(library.files.count == 2)
        #expect(library.files.allSatisfy { $0.isShortcut && $0.categoryID == group })
        #expect(!fm.fileExists(atPath: root.appendingPathComponent("索引.md").path))
        let entry = try #require(library.sidebarEntry(for: first))
        for _ in 0..<2 { #expect(await library.importShortcut(entry)?.addedFiles == 1) }
        await library.openWorkspace(root)
        #expect(library.files.filter(\.isShortcut).count == 2)
        #expect(library.sidebarEntry(for: first) == entry)
        #expect(library.sidebarEntry(for: second)?.isShortcut == true)
        #expect(try String(contentsOf: root.appendingPathComponent("索引 (2).md"), encoding: .utf8) == "# 一")
    }

    @Test func menuAndIconDistinguishOriginalFromCopy() async throws {
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: base) }
        let file = base.appendingPathComponent("示例.md")
        try Data("# Example".utf8).write(to: file)
        let library = NotesLibrary(fileURL: legacy)
        await library.openWorkspace(root)
        await library.rememberOriginal(file, to: nil, in: library.workspaceID)
        let original = try #require(library.sidebarEntry(for: file))
        var requested: NoteItem?
        let sidebar = NotesFileSidebar(library: library, isVisible: true, selectedCategory: .constant(nil),
            activeFile: nil, importing: false, importFeedback: nil, onOpen: { _ in }, onAdd: { _, _ in },
            onDrop: { _, _ in false }, onWorkspace: { _ in }, onFileAction: { action in
                if case .importShortcut(let entry) = action { requested = entry }
            }, actionsDisabled: false)
        let menu = sidebar.menu(file: original)
        #expect(menu.item(withTitle: "移除入口…") != nil)
        #expect(menu.item(withTitle: "删除库内文件…") == nil)
        let action = try #require(menu.item(withTitle: "导入副本到工作目录") as? NotesMenuItem)
        #expect(action.isEnabled)
        action.run()
        #expect(requested == original)
        _ = await library.importShortcut(original)
        let copy = try #require(library.files.first { !$0.isShortcut })
        #expect(sidebar.menu(file: copy).item(withTitle: "导入副本到工作目录") == nil)
        let outline = NotesOutline(sidebar: sidebar, categorySameLevelOnly: false, revision: library.revision)
        let coordinator = outline.makeCoordinator()
        let tree = NSOutlineView()
        let column = NSTableColumn(identifier: .init("notes"))
        tree.addTableColumn(column)
        tree.outlineTableColumn = column
        tree.dataSource = coordinator
        tree.delegate = coordinator
        coordinator.update(outline, tree)
        #expect(tree.numberOfRows == 2)
        var icons: [String: NSImage] = [:]
        for index in 0..<tree.numberOfRows {
            let row = try #require(tree.item(atRow: index))
            let cell = try #require(coordinator.outlineView(tree, viewFor: column, item: row) as? NSTableCellView)
            icons[try #require(cell.toolTip)] = try #require(cell.imageView?.image)
        }
        let link = try #require(icons["原文件入口 · " + original.fileURL.path])
        let document = try #require(icons[copy.fileURL.path])
        #expect(link.tiffRepresentation != document.tiffRepresentation)
    }
}
