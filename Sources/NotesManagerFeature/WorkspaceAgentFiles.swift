import CryptoKit
import Foundation
import NotesContentFeature

/// The host resolves the optional workspace key and verifies each relative path.
struct WorkspaceFileRequest {
    enum Action: String {
        case compare = "workspace_compare", links = "workspace_links", copy = "workspace_copy"
        case outline = "document_outline", reveal = "reveal_range", select = "set_selection"
        case selection = "get_selection", selections = "list_selections", active = "get_active_document", tabs = "list_open_tabs"
        case history = "sidebar_history", undo = "sidebar_undo"
        case sidebar = "workspace_sidebar", categories = "workspace_categories"
        case list = "workspace_list", search = "workspace_search", read = "workspace_read"
        case write = "workspace_write", edit = "workspace_edit", trash = "workspace_trash"
    }
    let turnID: UUID
    let action: Action
    let path: String
    let args: [String: Any]
    let offset: Int
    var mutatingFile: Bool { [.write, .edit, .trash, .sidebar, .undo, .copy, .reveal, .select].contains(action) }
    private var directory: Bool { action == .list || action == .search }
    private var manager: FileManager { .default }
    private var binary: Bool { args["encoding"] as? String == "base64" }
    private var version: String? { args["version"] as? String }

    init(_ name: String, _ args: [String: Any], turnID: UUID = UUID()) throws {
        self.turnID = turnID
        guard let action = Action(rawValue: name) else { throw NotesPluginPanelError("不支持该文件操作。") }
        self.action = action
        self.args = args
        let path = args["path"] as? String ?? ""
        self.path = path == "." ? "" : path
        offset = args["offset"] as? Int ?? 0
        guard offset >= 0 else { throw NotesPluginPanelError("起点不能为负。") }
        if [.sidebar, .history, .undo, .copy, .compare, .tabs, .active, .selections, .selection].contains(action) { return }
        if [.outline, .reveal, .select, .links].contains(action), args["path"] == nil { return }
        if action == .categories {
            guard args["path"] == nil, offset >= 0 else { throw NotesPluginPanelError("分类工具需要分类标识或名称，不能使用磁盘路径。") }
            return
        }
        guard offset >= 0, self.path.utf8.count <= 4096, directory || !self.path.isEmpty,
              !self.path.utf8.contains(0), !self.path.contains("\\"),
              self.path.isEmpty || self.path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
                  !$0.isEmpty && $0 != "." && $0 != ".." && $0.lowercased() != ".mdai"
              }) else { throw NotesPluginPanelError("请使用工作目录内的相对路径，不能访问内部索引。") }
    }

    func resolve(_ root: URL, makeParents: Bool = false) throws -> URL {
        guard root.resolvingSymlinksInPath().standardizedFileURL.path == root.path,
              try manager.attributesOfItem(atPath: root.path)[.type] as? FileAttributeType == .typeDirectory else {
            throw NotesPluginPanelError("工作目录已移动，请重新打开。")
        }
        var url = root
        let parts = path.split(separator: "/")
        for (i, part) in parts.enumerated() {
            let folder = directory || i + 1 < parts.count
            url.appendPathComponent(String(part), isDirectory: folder)
            let type = try? manager.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType
            if type == nil && makeParents && folder {
                try manager.createDirectory(at: url, withIntermediateDirectories: false)
            } else if type == nil && action == .write && !folder && version == nil {
                break
            } else if type != (folder ? .typeDirectory : .typeRegular) {
                throw NotesPluginPanelError("文件不存在、类型不符或路径含符号链接。")
            }
        }
        if !path.isEmpty { _ = try WorkspaceFiles.relative(url, in: root) }
        return url
    }

    private func digest(_ data: Data, _ namespace: String?) -> String {
        var hash = WorkspaceReadPage.hasher(path: path, namespace: namespace)
        hash.update(data: data)
        return hash.finalize().description
    }

    private func contents(_ url: URL) throws -> Data {
        guard try manager.attributesOfItem(atPath: url.path)[.type] as? FileAttributeType == .typeRegular else {
            throw NotesPluginPanelError("只可访问普通文件。")
        }
        return try Data(contentsOf: url, options: .mappedIfSafe)
    }

    private func list(_ root: URL, skip: Int? = nil, limit: Int = 150) throws -> [String: Any] {
        let base = try resolve(root)
        let query = args["query"] as? String ?? ""
        if action == .search && query.isEmpty { throw NotesPluginPanelError("请输入要查找的文字。") }
        let recursive = action == .search || args["recursive"] as? Bool == true
        var pending = [base], result = [[String: Any]]()
        var matched = 0, skipped = 0
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey, .fileSizeKey]
        while let folder = pending.popLast() {
            try Task.checkCancellation()
            guard folder.resolvingSymlinksInPath().standardizedFileURL.path == folder.standardizedFileURL.path else { continue }
            let items = try manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys))
            for file in items.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
                guard file.lastPathComponent.lowercased() != ".mdai",
                      let info = try? file.resourceValues(forKeys: keys), info.isSymbolicLink != true,
                      info.isRegularFile == true || info.isDirectory == true,
                      let relative = try? WorkspaceFiles.relative(file, in: root) else { continue }
                let dir = info.isDirectory == true
                if dir && recursive { pending.append(file) }
                var row: [String: Any] = ["path": relative, "type": dir ? "directory" : "file"]
                if !dir { row["bytes"] = info.fileSize }
                if action == .search {
                    let hit = file.lastPathComponent.localizedCaseInsensitiveContains(query)
                    if !dir, (info.fileSize ?? 0) <= 8_388_608,
                       let text = try? String(contentsOf: file, encoding: .utf8),
                       let range = text.range(of: query, options: .caseInsensitive) {
                        row["excerpt"] = String(text[..<range.lowerBound].suffix(80)) + String(text[range.lowerBound...].prefix(200))
                    } else {
                        if !dir && (info.fileSize ?? 0) > 8_388_608 { skipped += 1 }
                        if !hit { continue }
                    }
                }
                matched += 1
                if matched <= (skip ?? offset) { continue }
                if result.count == limit { return ["entries": result, "nextOffset": matched - 1, "largeFilesNotSearched": skipped] }
                result.append(row)
            }
        }
        return ["entries": result, "largeFilesNotSearched": skipped, "matched": matched]
    }

    private func read(_ page: WorkspaceReadPage) throws -> [String: Any] {
        var reply: [String: Any] = ["path": path, "version": page.version, "bytes": page.size]
        if args["metadataOnly"] as? Bool == true { return reply }
        let data = page.window
        var end = min(data.count, WorkspaceReadPage.limit)
        if binary {
            reply["content"] = data.prefix(end).base64EncodedString()
        } else {
            while end < data.count && end > 0 && data[end] & 0xc0 == 0x80 { end -= 1 }
            guard (end > 0 || offset == page.size), let text = String(data: data.prefix(end), encoding: .utf8),
                  !text.utf8.contains(0) else { throw NotesPluginPanelError("请使用 base64 读取二进制文件。") }
            reply["content"] = text
        }
        if offset + end < page.size { reply["nextOffset"] = offset + end }
        return reply
    }

    private func replacement(_ data: Data?) throws -> Data {
        if action == .write, let content = args["content"] as? String {
            if !binary { return Data(content.utf8) }
            if let decoded = Data(base64Encoded: content) { return decoded }
        }
        if action == .edit, var data, let old = args["oldText"] as? String, !old.isEmpty,
           let new = args["newText"] as? String, String(data: data, encoding: .utf8) != nil {
            let needle = Data(old.utf8)
            guard let range = data.range(of: needle), data.range(of: needle, options: .backwards) == range else {
                throw NotesPluginPanelError("原文未找到或不唯一，请重新读取并增加定位上下文。")
            }
            data.replaceSubrange(range, with: new.utf8)
            return data
        }
        throw NotesPluginPanelError("文件内容或编码无效。")
    }

    // A lookup without a workspace spans the group. A file operation must identify
    // exactly one root, irrespective of the active tab or current tree selection.
    @MainActor func perform(id: String, group: WorkspaceGroup, editor: PageWorkspace) async throws -> [String: Any] {
        guard id == group.generation, group.ready else {
            throw NotesPluginPanelError("工作目录列表已变化，请重新发送。")
        }
        if [.tabs, .active, .selection, .selections, .outline, .reveal, .select].contains(action) {
            let result = try await editorRequest(group: group, editor: editor, generation: id)
            guard group.generation == id else { throw CancellationError() }
            return result
        }
        let members = group.members
        guard !members.isEmpty else { throw NotesPluginPanelError("请先添加工作目录。") }
        if [.compare, .links, .copy].contains(action) {
            let result = try await batchRequest(group: group, generation: id)
            guard group.generation == id else { throw CancellationError() }
            return result
        }
        if action == .history {
            let rows = try await group.sidebarHistory(generation: id)
            if args["turnID"] != nil {
                guard let uuid = (args["turnID"] as? String).flatMap(UUID.init(uuidString:)),
                      let turn = rows.first(where:{ $0.id == uuid }) else {
                    throw NotesPluginPanelError("找不到对应的侧栏整理记录。")
                }
                let roots = members.compactMap(\.workspace)
                let detail = try await Task.detached { try SidebarHistory.details(turn,roots:roots,offset:offset) }.value
                guard group.generation == id else { throw CancellationError() }
                return detail
            }
            let page = rows.dropFirst(offset).prefix(50)
            var reply: [String: Any] = ["turns": page.map { $0.summary }, "totalTurns": rows.count]
            if offset + page.count < rows.count { reply["nextOffset"] = offset + page.count }
            return reply
        }
        if action == .undo {
            guard let uuid = (args["turnID"] as? String).flatMap(UUID.init(uuidString:)) else {
                throw NotesPluginPanelError("请先用 sidebar_history 确认要撤销的轮次。")
            }
            return try await group.undoSidebar(turn: uuid, generation: id)
        }
        if action == .sidebar { return try await updateSidebar(id: id, group: group) }
        if action == .categories { return try categoryListing(members) }
        if args["workspace"] != nil || members.count == 1 {
            let target: NotesLibrary
            if let key = args["workspace"] as? String,
               let item = members.first(where: { $0.workspace.map(WorkspaceGroup.key) == key }) {
                target = item
            } else if args["workspace"] == nil, let only = members.first, members.count == 1 {
                target = only
            } else { throw NotesPluginPanelError("工作目录标识无效，请使用本轮提供的 workspace key。") }
            guard let root = target.workspace else { throw CancellationError() }
            let key = WorkspaceGroup.key(root)
            var reply = try await perform(id: target.workspaceID, library: target, editor: editor,
                                          valid: { group.generation == id }, namespace: key)
            guard group.generation == id else { throw CancellationError() }
            reply["workspace"] = key
            return reply
        }
        guard directory, path.isEmpty else {
            throw NotesPluginPanelError("已打开多个工作目录，请指定 workspace 参数并使用相对路径。")
        }
        let roots = members.compactMap(\.workspace)
        let result: [String: Any] = try await Task.detached(priority: .userInitiated) {
            var rows = [[String: Any]](), skip = offset, large = 0
            for root in roots {
                let result = try list(root, skip: skip, limit: 150 - rows.count)
                let key = WorkspaceGroup.key(root)
                large += result["largeFilesNotSearched"] as? Int ?? 0
                for var row in result["entries"] as? [[String: Any]] ?? [] {
                    row["workspace"] = key
                    rows.append(row)
                }
                if result["nextOffset"] != nil {
                    return ["entries": rows, "nextOffset": offset + rows.count, "largeFilesNotSearched": large]
                }
                skip = max(0, skip - (result["matched"] as? Int ?? 0))
            }
            return ["entries": rows, "largeFilesNotSearched": large]
        }.value
        guard group.generation == id else { throw CancellationError() }
        return WorkspaceCategoryTree.annotate(result, libraries: members)
    }

    @MainActor func perform(id: String, library: NotesLibrary, editor: PageWorkspace,
                            valid: () -> Bool = { true }, namespace: String? = nil) async throws -> [String: Any] {
        func currentRoot() throws -> URL {
            guard valid(), let root = library.workspace, library.workspaceID == id else {
                throw NotesPluginPanelError("工作目录已切换或关闭，请重新发送。")
            }
            return root
        }
        let root = try currentRoot()
        if action == .categories { return try categoryListing([library]) }
        guard [.list, .search, .read, .write, .edit, .trash].contains(action) else { throw NotesPluginPanelError("请通过已添加的工作目录操作侧栏。") }
        if directory {
            let result = try await Task.detached(priority: .userInitiated) { try list(root) }.value
            _ = try currentRoot()
            return WorkspaceCategoryTree.annotate(result, libraries: [library])
        }
        let creating = action == .write && version == nil
        if creating {
            let bytes = try replacement(nil)
            let file = try resolve(root, makeParents: true)
            try bytes.write(to: file, options: .withoutOverwriting)
            if file.deletingLastPathComponent().path == root.path { await library.openWorkspace(root) }
            return ["created": path, "version": digest(bytes, namespace)]
        }
        let file = try resolve(root)
        let tab = editor.documents.first { $0.file.path == file.path }
        let isCurrent = editor.document?.file.path == file.path
        let snapshot = tab?.supportsPreview != false ? try await editor.workspaceSnapshot(for: file) : nil
        _ = try currentRoot()
        // Use the same in-memory source as the sidebar, including edits not yet saved.
        let live = snapshot?.file.path == file.path && snapshot?.canEditDocument == true ? snapshot : nil
        if action == .read {
            let metadata = args["metadataOnly"] as? Bool == true
            if let live {
                let data = Data(live.text.utf8)
                let range = try WorkspaceReadPage.range(size: data.count, offset: offset, metadataOnly: metadata)
                return try read(WorkspaceReadPage(size: data.count, version: digest(data, namespace), window: data.subdata(in: range)))
            }
            let page = try await WorkspacePagedReader.shared.read(file: file, path: path, namespace: namespace,
                                                                 offset: offset, metadataOnly: metadata)
            guard try resolve(currentRoot()) == file else { throw CancellationError() }
            return try read(page)
        }
        let data = try live.map { Data($0.text.utf8) } ?? contents(file)
        guard version == digest(data, namespace) else { throw NotesPluginPanelError("文件版本已变化，请重新读取后再操作。") }
        if action == .trash {
            let before = try contents(file)
            if let tab {
                if let live, String(data: before, encoding: .utf8)?.replacingOccurrences(of: "\r\n", with: "\n")
                    .trimmingPrefix("\u{FEFF}") != live.text.replacingOccurrences(of: "\r\n", with: "\n")[...] {
                    throw NotesPluginPanelError("请先保存当前文档再移至废纸篓。")
                }
                try await editor.close(tab.file)
            }
            guard try resolve(currentRoot()) == file, try contents(file) == before else {
                throw NotesPluginPanelError("文件已变化，请重新读取。")
            }
            try manager.trashItem(at: file, resultingItemURL: nil)
            await library.openWorkspace(root)
            return ["trashed": path]
        }
        let updated = try replacement(data)
        if let live {
            guard !binary, let text = String(data: updated, encoding: .utf8), text.utf16.count <= 160_000 else {
                throw NotesPluginPanelError("请关闭此标签页，再写入二进制或大型文件。")
            }
            var edit: (old: String, new: String)?
            if action == .edit, let old = args["oldText"] as? String, let new = args["newText"] as? String {
                edit = (old, new)
            }
            try await editor.replaceWorkspaceDocument(live, text: text, edit: edit) {
                guard try resolve(currentRoot()) == file else { throw CancellationError() }
            }
            let saved = try await editor.workspaceSnapshot(for: file)
            return ["updated": path, "version": digest(Data((saved?.file == file ? saved?.text ?? text : text).utf8), namespace)]
        }
        // Tabs without a renderer will load the new bytes on activation. A
        // dormant HTML tab also checks matchesDisk before reusing its WebView.
        if let tab, isCurrent || (!tab.html && editor.webView(for: file) != nil) {
            try await editor.close(tab.file)
        }
        guard try resolve(currentRoot()) == file, try contents(file) == data else {
            throw NotesPluginPanelError("文件已变化，请重新读取。")
        }
        try updated.write(to: file, options: .atomic)
        if isCurrent { try await editor.open(file) }
        return ["updated": path, "version": digest(updated, namespace)]
    }
}
