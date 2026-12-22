import Foundation
import MdAICore

/// A view of the same rows as NotesOutline, including collapsed branches. The agent never opens the index.
struct WorkspaceCategoryTree {
    let key: String
    let version: String
    let categories: [UUID: NoteCategory]
    let children: [UUID?: [UUID]]
    let files: [UUID: NoteItem]
    let items: [UUID?: [UUID]]

    @MainActor init?(_ library: NotesLibrary) {
        guard let root = library.workspace, library.isLoaded else { return nil }
        key = WorkspaceGroup.key(root)
        version = Self.version(of: library)
        categories = library.categoriesByID
        children = library.sidebarCategoryChildren
        files = library.filesByID
        items = library.sidebarFileChildren
    }

    @MainActor static func version(of library: NotesLibrary) -> String {
        library.workspaceID + "-" + String(library.revision)
    }

    func path(_ id: UUID?) -> [String] {
        var names = [String](), seen = Set<UUID>()
        var next = id
        while let id = next, seen.insert(id).inserted, let c = categories[id] {
            names.append(c.name)
            next = c.parentID
        }
        return names.reversed()
    }

    func walk(from roots: [UUID], recursive: Bool = true) -> [UUID] {
        var pending = Array(roots.reversed()), seen = Set<UUID>(), result = [UUID]()
        while let id = pending.popLast() {
            guard seen.insert(id).inserted, categories[id] != nil else { continue }
            result.append(id)
            if recursive { pending.append(contentsOf: (children[id] ?? []).reversed()) }
        }
        return result
    }

    // Ordinary file tools can also answer "which category is this in?" without guessing from text.
    @MainActor static func annotate(_ response: [String: Any], libraries: [NotesLibrary]) -> [String: Any] {
        guard var rows = response["entries"] as? [[String: Any]], !rows.isEmpty else { return response }
        for library in libraries {
            guard let tree = WorkspaceCategoryTree(library) else { continue }
            var indices = [String: Int]()
            for (i, row) in rows.enumerated() where row["type"] as? String == "file" {
                guard (row["workspace"] as? String ?? tree.key) == tree.key,
                      let name = row["path"] as? String, !name.contains("/") else { continue }
                indices[name] = i
            }
            if indices.isEmpty { continue }
            for (parent, ids) in tree.items {
                for id in ids {
                    guard let item = tree.files[id], !item.isShortcut, let i = indices[item.name] else { continue }
                    rows[i]["categoryPath"] = tree.path(parent)
                    rows[i]["categoryID"] = parent?.uuidString
                }
            }
        }
        var result = response
        result["entries"] = rows
        return result
    }
}

extension WorkspaceFileRequest {
    @MainActor func categoryListing(_ members: [NotesLibrary]) throws -> [String: Any] {
        let name = (args["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = (args["categoryID"] as? String).flatMap(UUID.init(uuidString:))
        let filter = args["workspace"] as? String
        let recursive = args["recursive"] as? Bool ?? true
        let includeFiles = args["includeFiles"] as? Bool ?? true
        guard name?.isEmpty != true, name == nil || id == nil,
              args["name"] == nil || name != nil, args["categoryID"] == nil || id != nil,
              args["workspace"] == nil || filter != nil else {
            throw NotesPluginPanelError("请按分类名称或有效的 categoryID 查询。")
        }
        let trees = members.compactMap { WorkspaceCategoryTree($0) }.filter { filter == nil || $0.key == filter }
        guard !trees.isEmpty else { throw NotesPluginPanelError("工作目录标识无效。") }
        var rows = [[String: Any]](), total = 0, matches = 0
        func emit(_ row: @autoclosure () -> [String: Any]) {
            if total >= offset && rows.count < 150 { rows.append(row()) }
            total += 1
        }
        for tree in trees {
            func listFiles(_ parent: UUID?) {
                guard includeFiles else { return }
                let names = tree.path(parent)
                for itemID in tree.items[parent] ?? [] {
                    guard let file = tree.files[itemID] else { continue }
                    var row: [String: Any] = ["workspace": tree.key, "categoryPath": names, "itemID": file.id.uuidString,
                                              "type": file.isShortcut ? "shortcut" : "file"]
                    row["categoryID"] = parent?.uuidString
                    // An external shortcut grants neither access to its original nor disclosure of its absolute path.
                    row[file.isShortcut ? "name" : "path"] = file.name
                    emit(row)
                }
            }
            let roots = tree.children[nil] ?? []
            let selected: [UUID]
            if name != nil || id != nil {
                selected = tree.walk(from: roots).filter { candidate in
                    if let id { return candidate == id }
                    return tree.categories[candidate]?.name.caseInsensitiveCompare(name ?? "") == .orderedSame
                }
            } else {
                selected = roots
            }
            matches += selected.count
            for category in tree.walk(from: selected, recursive: recursive) {
                let direct = tree.items[category] ?? []
                let shortcuts = direct.filter { tree.files[$0]?.isShortcut == true }.count
                emit(["type": "category", "workspace": tree.key, "categoryID": category.uuidString,
                      "categoryPath": tree.path(category), "version": tree.version,
                      "icon": tree.categories[category]?.icon ?? "folder", "colorHex": tree.categories[category]?.colorHex ?? "",
                      "directFiles": direct.count - shortcuts, "directShortcuts": shortcuts,
                      "subcategories": tree.children[category]?.count ?? 0])
                listFiles(category)
            }
            if name == nil && id == nil { listFiles(nil) }
        }
        var result: [String: Any] = ["entries": rows, "matchedCategories": matches, "totalEntries": total]
        result["versions"] = Dictionary(uniqueKeysWithValues: trees.map { ($0.key, $0.version) })
        if total > offset + rows.count { result["nextOffset"] = offset + rows.count }
        return result
    }
}
