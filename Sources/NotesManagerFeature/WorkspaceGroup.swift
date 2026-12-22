import Foundation
import Combine
import CryptoKit
import MdAICore

/// Each folder owns its own index. Focus only determines where local UI actions land.
@MainActor final class WorkspaceGroup: ObservableObject {
    static let shared = WorkspaceGroup()
    private let defaults: UserDefaults
    private let dataURL: URL
    var sidebarTurnRegistry: URL {
        dataURL.deletingLastPathComponent().appendingPathComponent("sidebar-turns.sqlite")
    }
    let local: NotesLibrary
    private var observers: [ObjectIdentifier: AnyCancellable] = [:]
    private var startup: Task<Void, Never>?
    @Published private(set) var members: [NotesLibrary] = []
    @Published private(set) var active: NotesLibrary
    @Published private(set) var generation = UUID().uuidString
    @Published private(set) var ready = false
    @Published var error: String?
    struct Disclosure {
        let id = UUID()
        let owner: String
        let category: UUID?
        let expand: Bool
        let recursive: Bool
    }
    @Published var disclosure: Disclosure?
    private var saved: [String] = []
    private static let pathsKey = "notes.workspacePaths"

    init(defaults: UserDefaults? = nil, dataURL: URL = NotesPaths.applicationSupport.appendingPathComponent("notes.json")) {
        self.dataURL = dataURL
        self.defaults = defaults ?? NotesLibrary.profileDefaults
        let local = NotesLibrary(fileURL: dataURL)
        self.local = local
        active = local
        observe(local)
    }

    var visible: [NotesLibrary] { members.isEmpty ? [local] : members }
    var unavailable: [String] { saved.filter { path in !members.contains { $0.workspace?.path == path } } }

    private func observe(_ library: NotesLibrary) {
        observers[ObjectIdentifier(library)] = library.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
    }

    func focus(_ library: NotesLibrary) {
        guard active !== library, visible.contains(where: { $0 === library }) else { return }
        active = library
        defaults.set(library.workspace?.path, forKey: "notes.workspace")
    }

    func load() async {
        if let startup { await startup.value; return }
        let task = Task { @MainActor in
            let last = defaults.string(forKey: "notes.workspace")
            saved = defaults.stringArray(forKey: Self.pathsKey) ?? last.map { [$0] } ?? []
            let paths = saved
            for path in paths {
                do {
                    let url = URL(fileURLWithPath: path, isDirectory: true)
                    guard url.resolvingSymlinksInPath().standardizedFileURL.path == path else {
                        throw NotesIndexError("目录路径已变化，请重新添加。")
                    }
                    try await add(url, restoring: true)
                } catch { self.error = [self.error, path + " · " + error.localizedDescription].compactMap { $0 }.joined(separator: "\n") }
            }
            if members.isEmpty { await local.load() }
            else if let item = members.first(where: { $0.workspace?.path == last }) ?? members.first { focus(item) }
            ready = true
        }
        startup = task
        await task.value
    }

    nonisolated static func key(_ root: URL) -> String {
        "ws-" + SHA256.hash(data: Data(root.path.utf8)).prefix(10).map { String(format: "%02x", $0) }.joined()
    }

    func add(_ directory: URL, restoring: Bool = false) async throws {
        let root = directory.resolvingSymlinksInPath().standardizedFileURL
        guard root.isFileURL, !root.pathComponents.contains(where: { $0.lowercased() == ".mdai" }) else {
            throw NotesIndexError("不能将内部索引作为工作目录。")
        }
        if let existing = members.first(where: { $0.workspace?.path == root.path }) {
            if !restoring { focus(existing) }
            return
        }
        let library = NotesLibrary(fileURL: dataURL, expansionKey: Self.key(root))
        await library.openWorkspace(root)
        guard library.workspace == root else { throw NotesIndexError(library.error ?? "无法打开工作目录。") }
        guard !members.contains(where: { $0.workspace?.path == root.path }) else { return }
        observe(library)
        members.append(library)
        if !saved.contains(root.path) { saved.append(root.path) }
        generation = UUID().uuidString
        if !restoring {
            defaults.set(saved, forKey: Self.pathsKey)
            focus(library)
        }
    }

    func remove(path: String) async {
        saved.removeAll { $0 == path }
        defaults.set(saved, forKey: Self.pathsKey)
        if let item = members.first(where: { $0.workspace?.path == path }) {
            observers.removeValue(forKey: ObjectIdentifier(item))
            members.removeAll { $0 === item }
            generation = UUID().uuidString
            if active === item { focus(members.first ?? local) }
            if members.isEmpty { await local.load() }
        } else { objectWillChange.send() }
    }

    func title(for root: URL) -> String {
        let matches = members.filter { $0.workspace?.lastPathComponent == root.lastPathComponent }
        return matches.count > 1 ? root.lastPathComponent + " · " + root.deletingLastPathComponent().path : root.lastPathComponent
    }

    func owner(of file: URL) -> NotesLibrary? {
        members.filter { library in
            guard let root = library.workspace else { return false }
            return (try? WorkspaceFiles.relative(file, in: root)) != nil
        }.max { ($0.workspace?.path.count ?? 0) < ($1.workspace?.path.count ?? 0) }
    }

    var roots: [[String:String]] {
        members.compactMap { library in
            guard let root = library.workspace else { return nil }
            return ["key": Self.key(root), "name": root.lastPathComponent, "path": root.path]
        }
    }

    func reference(_ file: URL) -> String? {
        guard let root = owner(of: file)?.workspace, let path = try? WorkspaceFiles.relative(file, in: root) else { return nil }
        return members.count == 1 ? path : title(for: root) + " / " + path
    }
}
