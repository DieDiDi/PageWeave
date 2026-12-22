import AppKit
import SwiftUI
import Testing
@testable import NotesManagerFeature
@testable import NotesContentFeature

@Suite @MainActor struct WorkspaceGroupTests {
    @Test func multipleRootsAndRevocation() async throws {
        _ = NSApplication.shared
        let fm = FileManager.default
        let key = UUID().uuidString
        let base = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(key, isDirectory: true)
        let defaults = try #require(UserDefaults(suiteName: key))
        defer { defaults.removePersistentDomain(forName: key); try? fm.removeItem(at: base) }
        let local = base.appendingPathComponent("notes.json")
        let a = base.appendingPathComponent("A/项目", isDirectory: true)
        let b = base.appendingPathComponent("B/项目", isDirectory: true)
        let path = "同名.md"
        for dir in [a,b] {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data("待整理".utf8).write(to: dir.appendingPathComponent(path))
        }
        let group = WorkspaceGroup(defaults: defaults, dataURL: local)
        defaults.set(a.path, forKey: "notes.workspace")
        await group.load()
        try #require(group.members.count == 1)
        let initial = group.generation
        try await group.add(b)
        try await group.add(a)
        try #require(group.members.count == 2)
        let access = group.generation
        let first = group.members[0], second = group.members[1]
        #expect(group.title(for: a) != group.title(for: b))
        let editor = PageWorkspace(editorURL: base.appendingPathComponent("fixture.html"))
        @MainActor func call(_ name: String, _ args: [String:Any], _ grant: String? = nil) async throws -> [String:Any] {
            try await WorkspaceFileRequest("workspace_" + name, args).perform(id: grant ?? group.generation, group: group, editor: editor)
        }
        await #expect(throws: (any Error).self) { _ = try await call("list", [:], initial) }
        let left = WorkspaceGroup.key(a), right = WorkspaceGroup.key(b)
        let results = try await call("search", ["query":"待整理"])
        let rows = try #require(results["entries"] as? [[String:Any]])
        #expect(Set(rows.compactMap { $0["workspace"] as? String }) == [left, right])
        await #expect(throws: (any Error).self) { _ = try await call("write", ["path":"unsafe","content":"abc"]) }
        await #expect(throws: (any Error).self) { _ = try await call("read", ["workspace":"wrong","path":path]) }
        let source = try await call("read", ["workspace":left,"path":path])
        let version = try #require(source["version"] as? String)
        await #expect(throws: (any Error).self) {
            _ = try await call("trash", ["workspace":right,"path":path,"version":version])
        }
        group.focus(second)
        #expect(group.generation == access)
        _ = try await call("edit", ["workspace":left,"path":path,"version":version,"oldText":"待整理","newText":"已完成"],access)
        #expect(try String(contentsOf: a.appendingPathComponent(path), encoding: .utf8) == "已完成")
        #expect(try String(contentsOf: b.appendingPathComponent(path), encoding: .utf8) == "待整理")
        let new = try await call("write", ["workspace":left,"path":"copy.txt","content":"copy"])
        #expect(first.files.count == 2 && second.files.count == 1)
        _ = try await call("trash", ["workspace":left,"path":"copy.txt","version":try #require(new["version"] as? String)])
        #expect(first.files.count == 1 && second.files.count == 1)
        #expect(group.active === second)
        let restored = WorkspaceGroup(defaults: defaults, dataURL: local)
        await restored.load()
        #expect(restored.members.compactMap(\.workspace) == [a,b])
        #expect(restored.active.workspace == b)

        var urls = [URL]()
        let sidebar = NotesFileSidebar(library: group.active, isVisible: true, selectedCategory: .constant(nil),
            activeFile: nil, importing: false, importFeedback: nil, onOpen: { _ in }, onAdd: { _, _ in },
            onDrop: { _, _ in false }, onWorkspace: { _ in }, onFileAction: { _ in }, actionsDisabled: false,
            group: group, onSelectedURLs: { urls = $0 })
        let outline = NotesOutline(sidebar: sidebar, categorySameLevelOnly: false, revision: 1)
        let coordinator = outline.makeCoordinator()
        let tree = NoteTreeView()
        let column = NSTableColumn(identifier: .init("tests"))
        tree.addTableColumn(column)
        tree.outlineTableColumn = column
        tree.allowsMultipleSelection = true
        tree.dataSource = coordinator
        tree.delegate = coordinator
        coordinator.update(outline,tree)
        try #require(tree.numberOfRows == 4)
        #expect(coordinator.menu(0, in: tree)?.items.contains { $0.title == "移除工作目录…" } == true)
        tree.selectRowIndexes([1,3], byExtendingSelection: false)
        #expect(urls == [a.appendingPathComponent(path), b.appendingPathComponent(path)])
        #expect(group.generation == access)
        tree.selectRowIndexes([3], byExtendingSelection: false)
        #expect(group.active === second)
        await group.remove(path: b.path)
        coordinator.update(outline,tree)
        #expect(tree.numberOfRows == 2)
        #expect(group.active === first)
        #expect(fm.fileExists(atPath: b.appendingPathComponent(path).path))
        await #expect(throws: (any Error).self) { _ = try await call("list", [:],access) }
        await #expect(throws: (any Error).self) { _ = try await call("read", ["workspace":right,"path":path]) }
        try await group.add(b)
        await #expect(throws: (any Error).self) { _ = try await call("read", ["workspace":right,"path":path],access) }
        for i in 0..<148 {
            try Data().write(to: a.appendingPathComponent("item-\(i)"))
        }
        let full = try await call("list", [:])
        #expect((full["entries"] as? [[String:Any]])?.count == 150)
        #expect(full["nextOffset"] == nil)
        try Data().write(to: a.appendingPathComponent("one-more"))
        let page = try await call("list", [:])
        #expect(page["nextOffset"] as? Int == 150)
        let last = try await call("list", ["offset":150])
        let tail = try #require(last["entries"] as? [[String:Any]])
        #expect(tail.count == 1 && tail.first?["workspace"] as? String == right)
        await group.remove(path: a.path)
        await group.remove(path: b.path)
        let empty = WorkspaceGroup(defaults: defaults,dataURL:local)
        await empty.load()
        #expect(empty.members.isEmpty)
        await #expect(throws: (any Error).self) { _ = try await call("list", [:]) }
    }
}
