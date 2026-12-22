import AppKit
import Combine
import Foundation
import MdAICore

@MainActor
final class NotesLibrary: ObservableObject {
    static var shared: NotesLibrary { WorkspaceGroup.shared.active }
    private let legacyIndex: NotesIndex
    private var index: NotesIndex
    @Published private(set) var workspace: URL?
    private(set) var workspaceID = UUID().uuidString
    private let workspaceDefaults: UserDefaults?
    private let expansionURL: URL
    private var pending: Task<Void, Never>?
    @Published private(set) var revision = 0
    @Published var error: String?
    private(set) var isLoaded = false
    private var snapshot = NotesTreeSnapshot()
    private var sidebar = NotesSidebarContents()
    var filesByID: [UUID: NoteItem] { snapshot.filesByID }
    var categoriesByID: [UUID: NoteCategory] { snapshot.categoriesByID }
    var categoryChildren: [UUID?: [UUID]] { snapshot.categoryChildren }
    var fileChildren: [UUID?: [UUID]] { snapshot.fileChildren }
    var sidebarCategoryChildren: [UUID?: [UUID]] { sidebar.categories }
    var sidebarFileChildren: [UUID?: [UUID]] { sidebar.files }
    var affectedFolders: [UUID?]? { snapshot.affectedFolders }
    var files: [NoteItem] { snapshot.files }
    var categories: [NoteCategory] { snapshot.categories }

    func sidebarEntry(for file: URL) -> NoteItem? {
        filesByID.values.first { item in
            item.fileURL.path == file.path && (item.isShortcut || workspace == nil ||
                item.fileURL.deletingLastPathComponent().path == workspace?.path)
        }
    }

    static var profileDefaults: UserDefaults {
        if let profile = ProcessInfo.processInfo.environment["MDAI_PROFILE"], profile.hasPrefix("/") {
            return UserDefaults(suiteName: "PageWeave.profile." + Data(profile.utf8).base64EncodedString()
                .replacingOccurrences(of: "/", with: "_")) ?? .standard
        }
        return .standard
    }

    init(fileURL: URL? = nil, expansionKey: String? = nil) {
        let dataURL = fileURL ?? NotesPaths.applicationSupport.appendingPathComponent("notes.json")
        legacyIndex = NotesIndex(legacyURL: dataURL)
        index = legacyIndex
        workspaceDefaults = fileURL == nil ? Self.profileDefaults : nil
        let original = dataURL.deletingPathExtension().appendingPathExtension("expanded-categories.json")
        expansionURL = expansionKey.map { original.deletingLastPathComponent().appendingPathComponent($0 + ".expanded-categories.json") } ?? original
        if expansionKey != nil && !FileManager.default.fileExists(atPath: expansionURL.path),
           let data = try? Data(contentsOf: original) {
            try? data.write(to: expansionURL, options: .withoutOverwriting)
        }
    }

    func loadExpandedCategories() -> Set<UUID> {
        guard let data = try? Data(contentsOf: expansionURL),
              let ids = try? JSONDecoder().decode(Set<UUID>.self, from: data) else { return [] }
        return ids
    }

    func saveExpandedCategories(_ ids: Set<UUID>) {
        do {
            try JSONEncoder().encode(ids).write(to: expansionURL, options: .atomic)
        } catch {
            self.error = "无法保存分类展开状态：\(error.localizedDescription)"
        }
    }

    // Serialize commit AND UI publication. A later move must never publish before an earlier import.
    private func enqueue<T>(_ operation: @escaping @MainActor () async throws -> T) async throws -> T {
        let previous = pending
        let task = Task { @MainActor () throws -> T in
            await previous?.value
            return try await operation()
        }
        pending = Task { _ = await task.result }
        return try await task.value
    }

    private func perform<T>(reportError: Bool = true, _ operation: @escaping @MainActor () async throws -> T) async -> T? {
        do { return try await enqueue(operation) }
        catch {
            if reportError { self.error = error.localizedDescription }
            return nil
        }
    }

    func finishPendingChanges() async { await pending?.value }

    func changeSidebar(turn: UUID, name: String, registry: URL, _ operation: @escaping @MainActor (NotesIndex) async throws -> (NotesChange?, [String: Any])) async throws -> [String: Any] {
        try await enqueue {
            let recording = !["expand", "collapse"].contains(name)
            if recording { try await self.index.startSidebarRecording(turn: turn, operation: name, registry: registry) }
            let change: NotesChange?, result: [String: Any]
            do { (change, result) = try await operation(self.index) }
            catch {
                if recording { try? await self.index.stopSidebarRecording() }
                throw error
            }
            if recording { try await self.index.stopSidebarRecording() }
            if let change { await self.apply(change) }
            var response = result
            if change != nil { response["turnID"] = turn.uuidString }
            response["changed"] = change != nil
            response["version"] = WorkspaceCategoryTree.version(of: self)
            return response
        }
    }

    func load() async {
        _ = await perform {
            guard !self.isLoaded else { return }
            if let path = self.workspaceDefaults?.string(forKey: "notes.workspace") {
                do {
                    try await self.activate(URL(fileURLWithPath: path, isDirectory: true))
                    return
                } catch {
                    self.error = "无法打开上次的工作目录「\(path)」。\(error.localizedDescription)"
                }
            }
            try await self.activate(nil)
        }
    }

    private func activate(_ directory: URL?) async throws {
        let root = directory?.resolvingSymlinksInPath().standardizedFileURL
        let next = try root.map(WorkspaceFiles.index) ?? legacyIndex
        var data = try await next.load()
        if let root {
            let missing = data.files.filter {
                guard !$0.isShortcut else { return false }
                return (try? WorkspaceFiles.relative($0.fileURL, in: root)) == nil ||
                (try? $0.fileURL.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) != true
            }
            let ids = Set(missing.map(\.id))
            let known = Set(data.files.filter { !ids.contains($0.id) }.map { $0.fileURL.path })
            let entries = try await Task.detached(priority: .utility) {
                try WorkspaceFiles.discover(root, known: known)
            }.value
            if !ids.isEmpty { _ = try await next.remove(NotesSelection(files: ids)) }
            if !entries.isEmpty { _ = try await next.importScan(NotesImportScan(entries: entries), to: nil) }
            if !ids.isEmpty || !entries.isEmpty { data = try await next.load() }
        }
        let loadedData = data
        let replacement = await Task.detached(priority: .userInitiated) {
            let snapshot = NotesTreeSnapshot(replacingWith: loadedData)
            return (snapshot, snapshot.sidebarContents(in: root))
        }.value
        index = next
        (snapshot, sidebar) = replacement
        isLoaded = true
        if workspace != root { workspaceID = UUID().uuidString }
        workspace = root
        workspaceDefaults?.set(root?.path, forKey: "notes.workspace")
        revision += 1
    }

    func openWorkspace(_ directory: URL?) async {
        _ = await perform { try await self.activate(directory) }
    }

    func migrateLegacy(to directory: URL) async {
        _ = await perform {
            let root = directory.resolvingSymlinksInPath().standardizedFileURL
            let target = try WorkspaceFiles.index(root)
            let existing = try await target.load()
            let source = try await self.legacyIndex.load()
            let known = Set(existing.files.filter {
                $0.isShortcut || ((try? WorkspaceFiles.relative($0.fileURL, in: root)) != nil &&
                    (try? $0.fileURL.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true)
            }.map(\.id))
            let missing = Set(existing.files.filter { !known.contains($0.id) }.map(\.id))
            if !missing.isEmpty { _ = try await target.remove(NotesSelection(files: missing)) }
            var copied = NotesLibraryData(categories: source.categories)
            var created: [URL] = []
            let attachments = WorkspaceAttachments(root: root)
            var failed: [String] = []
            for var note in source.files where !known.contains(note.id) {
                if note.isShortcut {
                    copied.files.append(note)
                    continue
                }
                let original = note.fileURL.resolvingSymlinksInPath()
                do {
                    guard try original.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
                        throw NotesIndexError("请选择一个现有文件。")
                    }
                    if (try? WorkspaceFiles.relative(original, in: root)) == nil {
                        let file = WorkspaceFiles.unique(note.name, at: root)
                        try WorkspaceFiles.manager.copyItem(at: original, to: file)
                        do { try attachments.rewrite(original, at: file, created: &created) }
                        catch {
                            try? WorkspaceFiles.manager.removeItem(at: file)
                            throw error
                        }
                        created.append(file)
                        note.fileURL = file
                    }
                    copied.files.append(note)
                } catch { failed.append("\(note.fileURL.path)（\(error.localizedDescription)）") }
            }
            do { try await target.migrate(copied) }
            catch {
                for file in created.reversed() { try? WorkspaceFiles.manager.removeItem(at: file) }
                throw error
            }
            try await self.activate(root)
            if !failed.isEmpty {
                self.error = "部分笔记未迁入。请在旧库中重新定位，再运行复制。\n" + failed.joined(separator: "\n")
            }
        }
    }

    func createNote(named name: String, category: UUID?, markdown: String = "", html: Bool = false) async -> URL? {
        await perform {
            guard let root = self.workspace else { throw NotesIndexError("请先打开工作目录。") }
            let suffix = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let ext = html || suffix.hasSuffix(".html") || suffix.hasSuffix(".htm")
                ? (suffix.hasSuffix(".htm") ? "htm" : "html") : "md"
            let file = root.appendingPathComponent(try WorkspaceFiles.noteName(name, extension: ext))
            let content = ext == "md" ? markdown : """
                <!doctype html>
                <html lang="zh-CN">
                <head>
                  <meta charset="utf-8">
                  <meta name="viewport" content="width=device-width, initial-scale=1">
                  <title>新页面</title>
                </head>
                <body>
                  <h1>新页面</h1>
                </body>
                </html>

                """
            try Data(content.utf8).write(to: file, options: .withoutOverwriting)
            do {
                let (change, _) = try await self.index.importScan(NotesImportScan(entries: [.file(file)]), to: category)
                await self.apply(change)
                return file
            } catch {
                try? WorkspaceFiles.manager.removeItem(at: file)
                throw error
            }
        }
    }

    func rename(_ id: UUID, to name: String) async -> URL? {
        await perform {
            guard let root = self.workspace, self.filesByID[id]?.isShortcut == false, let original = self.filesByID[id]?.fileURL else {
                throw NotesIndexError("请重新选择库内文件。")
            }
            _ = try WorkspaceFiles.relative(original, in: root)
            let target = original.deletingLastPathComponent()
                .appendingPathComponent(try WorkspaceFiles.noteName(name, extension: original.pathExtension))
            guard target.path != original.path else { return original }
            try WorkspaceFiles.manager.moveItem(at: original, to: target)
            do { await self.apply(try await self.index.relocate(id, to: target)) }
            catch {
                try? WorkspaceFiles.manager.moveItem(at: target, to: original)
                throw error
            }
            return target
        }
    }

    func trash(_ ids: Set<UUID>) async {
        guard !ids.isEmpty else { return }
        _ = await perform {
            guard let root = self.workspace else {
                throw NotesIndexError("请重新选择库内文件。")
            }
            let files = try ids.map { id in
                guard self.filesByID[id]?.isShortcut == false, let file = self.filesByID[id]?.fileURL else {
                    throw NotesIndexError("选中的文件入口已变化，请重新选择。")
                }
                return file
            }
            let (moves, filesystemError) = try await Task.detached(priority: .utility) {
                let manager = WorkspaceFiles.manager
                func validate(_ file: URL) throws {
                    _ = try WorkspaceFiles.relative(file, in: root)
                    guard (try? manager.attributesOfItem(atPath: file.path))?[.type] as? FileAttributeType == .typeRegular else {
                        throw NotesIndexError("「\(file.lastPathComponent)」已移动或删除，请刷新工作目录。")
                    }
                }
                for file in files { try validate(file) }
                var moves: [(original: URL, trash: URL?)] = []
                do {
                    for file in files {
                        try validate(file)
                        var trash: NSURL?
                        try manager.trashItem(at: file, resultingItemURL: &trash)
                        moves.append((original: file, trash: trash as URL?))
                    }
                    return (moves, nil as Error?)
                } catch {
                    return (moves, error)
                }
            }.value
            do {
                if let filesystemError { throw filesystemError }
                await self.apply(try await self.index.remove(NotesSelection(files: ids)))
            } catch {
                let unrestored = await Task.detached(priority: .utility) {
                    moves.reversed().compactMap { move -> String? in
                        if let trash = move.trash {
                            do {
                                _ = try WorkspaceFiles.relative(move.original, in: root)
                                try WorkspaceFiles.manager.moveItem(at: trash, to: move.original)
                                return nil
                            } catch { /* Keep the file in the Trash if the original location is unavailable. */ }
                        }
                        return move.original.lastPathComponent
                    }
                }.value
                if !unrestored.isEmpty {
                    try? await self.activate(root)
                    throw NotesIndexError("\(error.localizedDescription)\n无法自动还原的文件已移至废纸篓：\(unrestored.joined(separator: "、"))")
                }
                throw error
            }
        }
    }

    private func apply(_ change: NotesChange) async {
        let previous = snapshot
        let root = workspace
        (snapshot, sidebar) = await Task.detached(priority: .userInitiated) {
            var next = previous
            next.apply(change)
            return (next, next.sidebarContents(in: root))
        }.value
        revision += 1
    }

    func rememberOriginal(_ file: URL, to category: UUID?, in workspaceID: String) async {
        _ = await perform {
            guard self.isLoaded, self.workspaceID == workspaceID else {
                throw NotesIndexError("工作目录已切换，请重新打开原文件以保留入口。")
            }
            let source = file.resolvingSymlinksInPath().standardizedFileURL
            guard self.sidebarEntry(for: source) == nil else { return }
            try Self.validateOriginal(source)
            await self.apply(try await self.index.addShortcut(source, to: category))
        }
    }

    static let originalExtensions = ["md", "markdown", "mdx", "html", "htm"]

    static func validateOriginal(_ file: URL) throws {
        guard file.isFileURL, originalExtensions.contains(file.pathExtension.lowercased()),
              (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
              WorkspaceFiles.manager.isReadableFile(atPath: file.path) else {
            throw NotesIndexError("无法读取原文件「\(file.lastPathComponent)」。请右键入口重新定位 Markdown 或 HTML 文件。")
        }
    }

    func importShortcut(_ entry: NoteItem) async -> NotesImportResult? {
        let source = index
        return await perform {
            guard self.workspace != nil, self.index === source, entry.isShortcut, self.filesByID[entry.id] == entry else {
                throw NotesIndexError("工作目录或入口已变化，请重新选择。")
            }
            try Self.validateOriginal(entry.fileURL)
            let scan = NotesImportScan(entries: [.file(entry.fileURL)])
            return try await self.importScan(scan, to: entry.categoryID, forceCopy: true).result
        }
    }

    func materializeLinkedFile(_ file: URL) async -> URL? {
        await perform {
            guard file.isFileURL else { throw NotesIndexError("链接没有指向本地文件。") }
            let source = file.resolvingSymlinksInPath().standardizedFileURL
            guard (try? source.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
                  WorkspaceFiles.manager.isReadableFile(atPath: source.path) else {
                throw NotesIndexError("链接文件「\(source.lastPathComponent)」不存在或无法读取。")
            }
            guard let root = self.workspace else { return source }
            if source.path.hasPrefix(root.path + "/") {
                _ = try WorkspaceFiles.relative(source, in: root)
                if self.filesByID.values.contains(where: { $0.fileURL.path == source.path }) { return source }
            }

            let (entries, _) = try await self.importScan(NotesImportScan(entries: [.file(source)]), to: nil)
            guard case .file(let destination)? = entries.entries.first else {
                throw NotesIndexError("无法将链接文件复制到工作目录。")
            }
            return destination
        }
    }

    func importEntries(_ urls: [URL], to target: UUID?) async -> NotesImportResult? {
        let root = workspace
        let (scan, inLibrary) = await Task.detached(priority: .utility) {
            guard let root else { return (NotesImportScan.read(urls), NotesImportScan()) }
            let inputs = urls.map { $0.resolvingSymlinksInPath().standardizedFileURL }
            let internalFiles = inputs.filter {
                (try? WorkspaceFiles.relative($0, in: root)) != nil &&
                (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
            }
            let external = inputs.filter { $0.path != root.path && !$0.path.hasPrefix(root.path + "/") }
            return (NotesImportScan.read(external, excluding: root), NotesImportScan.read(internalFiles))
        }.value
        guard !Task.isCancelled else { return nil }
        return await perform {
            try await self.importScan(scan, inLibrary: inLibrary, to: target).result
        }
    }

    private func importScan(_ scan: NotesImportScan, inLibrary: NotesImportScan = NotesImportScan(),
                            to target: UUID?, forceCopy: Bool = false) async throws -> (entries: NotesImportScan, result: NotesImportResult) {
        let root = workspace
        let (materialized, created) = try await Task.detached(priority: .utility) {
            var created: [URL] = []
            do {
                let materialized = try root.map { try WorkspaceFiles.copy(scan, into: $0, created: &created, forceCopy: forceCopy) } ?? scan
                return (materialized, created)
            } catch {
                for file in created.reversed() { try? WorkspaceFiles.manager.removeItem(at: file) }
                throw error
            }
        }.value
        do {
            var entries = materialized
            entries.entries += inLibrary.entries
            let (change, result) = try await index.importScan(entries, to: target)
            await apply(change)
            return (entries, result)
        } catch {
            for file in created.reversed() { try? WorkspaceFiles.manager.removeItem(at: file) }
            throw error
        }
    }

    func dataForPackaging() async -> NotesLibraryData? {
        await perform {
            let included = self.files.filter { !$0.isShortcut }
            guard self.isLoaded, !included.isEmpty || !self.categories.isEmpty else {
                throw NotesPackageError(message: "笔记库中还没有可打包的内容。")
            }
            return NotesLibraryData(files: included, categories: self.categories)
        }
    }

    func registerCreatedNote(_ file: URL) async -> Bool {
        await perform(reportError: false) {
            let values = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard values.isRegularFile == true, values.isSymbolicLink != true else { return false }

            let scan = NotesImportScan(entries: [.file(file)])
            let (change, result) = try await self.index.importScan(scan, to: nil)
            if result.duplicates == 1 {
                // A file recreated at a previously registered path keeps its existing entry ID.
                guard let existing = self.filesByID.values.first(where: { $0.fileURL.path == file.path }) else { return false }
                if existing.categoryID != nil {
                    await self.apply(try await self.index.move([existing.id], to: nil))
                }
                return true
            }
            guard result.addedFiles == 1 else { return false }
            await self.apply(change)
            return true
        } ?? false
    }

    @discardableResult
    func move(_ id: UUID, to target: UUID?) async -> Bool {
        await move([id], to: target)
    }

    @discardableResult
    func move(_ ids: Set<UUID>, to target: UUID?) async -> Bool {
        guard !ids.isEmpty else { return false }
        return await perform { await self.apply(try await self.index.move(ids, to: target)); return true } ?? false
    }

    func canMoveSelection(_ selection: NotesSelection, categoryOrder: [UUID], to destination: NotesDropDestination) -> Bool {
        guard isLoaded else { return false }
        return NotesDropPlan(selection: selection, categoryOrder: categoryOrder, destination: destination,
                             categoriesByID: categoriesByID, filesByID: filesByID,
                             siblings: categoryChildren[destination.parentID] ?? []) != nil
    }

    func moveSelection(_ selection: NotesSelection, categoryOrder: [UUID], to destination: NotesDropDestination) async -> Bool {
        let source = index
        return await perform {
            guard self.index === source, self.isLoaded,
                  let change = try await source.moveSelection(selection, categoryOrder: categoryOrder, to: destination) else { return false }
            await self.apply(change)
            return true
        } ?? false
    }

    func canMoveCategory(_ id: UUID, to target: UUID?) -> Bool {
        guard let category = categoriesByID[id], category.parentID != target else { return false }
        var parent = target
        var visited: Set<UUID> = [id]
        while let candidate = parent {
            guard visited.insert(candidate).inserted, let ancestor = categoriesByID[candidate] else { return false }
            parent = ancestor.parentID
        }
        return categoryChildren[target]?.contains { categoriesByID[$0]?.name == category.name } != true
    }

    func moveCategory(_ id: UUID, to target: UUID?) async -> Bool {
        await perform {
            guard let change = try await self.index.moveCategory(id, to: target) else { return false }
            await self.apply(change)
            return true
        } ?? false
    }

    func reorderCategory(_ id: UUID, before siblingID: UUID?, in parent: UUID?) async -> Bool {
        await perform {
            guard let change = try await self.index.reorderCategory(id, before: siblingID, in: parent) else { return false }
            await self.apply(change)
            return true
        } ?? false
    }

    func relocate(_ id: UUID, to url: URL) async {
        _ = await perform {
            if self.filesByID[id]?.isShortcut == true {
                let source = url.resolvingSymlinksInPath().standardizedFileURL
                try Self.validateOriginal(source)
                if let existing = self.sidebarEntry(for: source), existing.id != id {
                    throw NotesIndexError("这个文件已在侧栏中。")
                }
            }
            await self.apply(try await self.index.relocate(id, to: url))
        }
    }
    func remove(_ id: UUID) async {
        let selection = NotesSelection(files: [id])
        await remove(selection, confirmed: selection)
    }

    func removal(for selection: NotesSelection) -> NotesSelection {
        snapshot.removal(for: selection)
    }

    @discardableResult
    func remove(_ selection: NotesSelection, confirmed: NotesSelection) async -> Bool {
        guard !confirmed.isEmpty else { return false }
        return await perform {
            guard self.removal(for: selection) == confirmed else {
                throw NotesIndexError("选中的分类或笔记入口已变化，请重新确认删除范围。")
            }
            // Removing a category never removes the shortcuts it contains.
            let keep = confirmed.files.filter { id in
                self.filesByID[id]?.isShortcut == true ? !selection.files.contains(id) : self.workspace != nil
            }
            let removed = NotesSelection(files: confirmed.files.subtracting(keep), categories: confirmed.categories)
            await self.apply(try await self.index.remove(removed, unassign: keep))
            return true
        } ?? false
    }
    func saveCategory(id: UUID?, parentID: UUID?, name: String, icon: String, colorHex: String?) async -> UUID? {
        await perform {
            let (change, id) = try await self.index.saveCategory(id: id, parent: parentID, name: name, icon: icon, color: colorHex)
            await self.apply(change)
            return id
        }
    }
}

private struct NotesSidebarContents: Sendable {
    var categories: [UUID?: [UUID]] = [:]
    var files: [UUID?: [UUID]] = [:]
}

private struct NotesTreeSnapshot: Sendable {
    private(set) var filesByID: [UUID: NoteItem] = [:]
    private(set) var categoriesByID: [UUID: NoteCategory] = [:]
    private(set) var categoryChildren: [UUID?: [UUID]] = [:]
    private(set) var fileChildren: [UUID?: [UUID]] = [:]
    private(set) var affectedFolders: [UUID?]?
    private var fileOrder: [UUID] = []
    var files: [NoteItem] { fileOrder.compactMap { filesByID[$0] } }
    var categories: [NoteCategory] { Array(categoriesByID.values) }

    init() {}

    init(replacingWith data: NotesLibraryData) {
        apply(NotesChange(saved: data))
        // Replacing the library invalidates all previous rows, including when the new library is empty.
        affectedFolders = nil
    }

    func sidebarContents(in workspace: URL?) -> NotesSidebarContents {
        guard let workspace else { return NotesSidebarContents(categories: categoryChildren, files: fileChildren) }
        let prefix = workspace.path == "/" ? "/" : workspace.path + "/"
        var rootFiles: Set<UUID> = []
        var folderCategories: Set<UUID> = []
        var rootFileCategories: Set<UUID> = []
        for file in filesByID.values {
            let path = file.fileURL.path
            guard file.isShortcut || path.hasPrefix(prefix) else { continue }
            let parts = path.dropFirst(prefix.count).split(separator: "/")
            if file.isShortcut || parts.count == 1 {
                rootFiles.insert(file.id)
                if let id = file.categoryID { rootFileCategories.insert(id) }
                continue
            }
            // Older scans created plain categories whose names matched the on-disk folder path.
            var parent = file.categoryID
            for component in parts.dropLast().reversed() {
                guard let id = parent, let category = categoriesByID[id], category.name == String(component) else { break }
                if (category.icon.isEmpty || category.icon == "folder"), category.colorHex == nil {
                    folderCategories.insert(id)
                }
                parent = category.parentID
            }
        }

        // Keep authored categories, root-level file assignments, and the ancestors needed to display them.
        var pending = Array(Set(categoriesByID.keys).subtracting(folderCategories).union(rootFileCategories))
        var visibleCategories: Set<UUID> = []
        while let id = pending.popLast() {
            guard visibleCategories.insert(id).inserted, let parent = categoriesByID[id]?.parentID else { continue }
            pending.append(parent)
        }
        return NotesSidebarContents(
            categories: categoryChildren.mapValues { $0.filter { visibleCategories.contains($0) } },
            files: fileChildren.mapValues { $0.filter { rootFiles.contains($0) } }
        )
    }

    func removal(for selection: NotesSelection) -> NotesSelection {
        var result = NotesSelection(files: Set(selection.files.filter { filesByID[$0] != nil }))
        var pending = Array(selection.categories)
        while let id = pending.popLast() {
            guard categoriesByID[id] != nil, result.categories.insert(id).inserted else { continue }
            result.files.formUnion(fileChildren[id] ?? [])
            pending.append(contentsOf: categoryChildren[id] ?? [])
        }
        return result
    }

    mutating func apply(_ change: NotesChange) {
        var affected: [UUID?] = []
        var touched = Set<UUID?>()
        func touch(_ id: UUID?) { if touched.insert(id).inserted { affected.append(id) } }
        var detachedByFolder: [UUID?: Set<UUID>] = [:]
        for id in change.removed.files {
            if let old = filesByID.removeValue(forKey: id) {
                detachedByFolder[old.categoryID, default: []].insert(id)
            }
        }
        if !change.removed.files.isEmpty {
            fileOrder.removeAll { change.removed.files.contains($0) }
        }
        for file in change.saved.files {
            if let old = filesByID[file.id], old.categoryID != file.categoryID {
                detachedByFolder[old.categoryID, default: []].insert(file.id)
            }
        }
        for (parent, ids) in detachedByFolder {
            fileChildren[parent]?.removeAll { ids.contains($0) }
            touch(parent)
        }
        for f in change.saved.files {
            if let old = filesByID[f.id] {
                if old.categoryID != f.categoryID {
                    fileChildren[f.categoryID, default: []].append(f.id)
                }
            } else {
                fileChildren[f.categoryID, default: []].append(f.id)
                fileOrder.append(f.id)
            }
            filesByID[f.id] = f
            touch(f.categoryID)
        }
        let notes = filesByID
        for id in affected {
            fileChildren[id]?.sort { a, b in
                let order = (notes[a]?.name ?? "").localizedStandardCompare(notes[b]?.name ?? "")
                return order == .orderedSame ? a.uuidString < b.uuidString : order == .orderedAscending
            }
        }
        for id in change.removed.categories {
            categoriesByID.removeValue(forKey: id)
            fileChildren.removeValue(forKey: id)
        }
        if !change.removed.categories.isEmpty || !change.saved.categories.isEmpty {
            for c in change.saved.categories { categoriesByID[c.id] = c }
            categoryChildren = Dictionary(grouping: categoriesByID.values, by: \.parentID).mapValues {
                $0.sorted { ($0.sortOrder, $0.id.uuidString) < ($1.sortOrder, $1.id.uuidString) }.map(\.id)
            }
            affectedFolders = nil
        } else { affectedFolders = affected }
    }
}
