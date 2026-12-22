import AppKit
import Foundation
import MdAICore

extension WorkspaceFileRequest {
    /// Uses the same serialized index and publication path as drag/drop and the category editor.
    @MainActor func updateSidebar(id: String, group: WorkspaceGroup) async throws -> [String: Any] {
        guard let key = args["workspace"] as? String,
              let library = group.members.first(where: { $0.workspace.map(WorkspaceGroup.key) == key }),
              let op = args["operation"] as? String else {
            throw NotesPluginPanelError("请指定已添加的工作目录及侧栏操作。")
        }
        return try await library.changeSidebar(turn: turnID, name: op, registry: group.sidebarTurnRegistry) { index in
            guard group.generation == id, let tree = WorkspaceCategoryTree(library),
                  args["version"] as? String == tree.version else {
                throw NotesPluginPanelError("侧栏已变化，请用 workspace_categories 获取当前版本。")
            }
            let visible = Set(tree.walk(from: tree.children[nil] ?? []))
            func category(_ parameter: String) throws -> UUID {
                guard let text = args[parameter] as? String, let value = UUID(uuidString: text), visible.contains(value) else {
                    throw NotesPluginPanelError("没有找到对应的侧栏分类，请核对 \(parameter)。")
                }
                return value
            }
            func target() throws -> UUID? {
                if args["targetID"] as? String == "root" { return nil }
                return try category("targetID")
            }
            func selectedItems() throws -> Set<UUID> {
                let visibleItems = Set(tree.items.values.joined())
                let ids = args["itemIDs"] as? [String] ?? []
                let paths = args["paths"] as? [String] ?? []
                var selected = Set<UUID>()
                for text in ids {
                    guard let value = UUID(uuidString: text), visibleItems.contains(value) else {
                        throw NotesPluginPanelError("入口或文件标识无效，未修改任何归属。")
                    }
                    selected.insert(value)
                }
                if !paths.isEmpty {
                    let names = Set(paths)
                    let matches = tree.files.values.filter { !$0.isShortcut && visibleItems.contains($0.id) && names.contains($0.name) }
                    guard matches.count == names.count else {
                        throw NotesPluginPanelError("部分文件未在侧栏中找到，请核对文件名或使用 itemIDs。")
                    }
                    selected.formUnion(matches.map(\.id))
                }
                guard !selected.isEmpty else { throw NotesPluginPanelError("请选择侧栏文件或入口。") }
                return selected
            }
            var response: [String: Any] = ["workspace": key, "operation": op]
            let change: NotesChange?
            switch op {
            case "create", "update":
                guard op != "update" || ["name", "colorHex", "icon"].contains(where: { args[$0] != nil }) else {
                    throw NotesPluginPanelError("请提供要更新的名称、图标或颜色。")
                }
                let original = op == "update" ? tree.categories[try category("categoryID")] : nil
                let parent = original != nil ? original?.parentID : try target()
                let name = (args["name"] as? String ?? original?.name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty, name.count <= 255, name.rangeOfCharacter(from: .controlCharacters) == nil else {
                    throw NotesPluginPanelError("请输入有效的分类名称。")
                }
                let icon = args["icon"] as? String ?? original?.icon ?? "folder"
                if args["icon"] != nil && NSImage(systemSymbolName: icon, accessibilityDescription: nil) == nil {
                    throw NotesPluginPanelError("请选择有效的 SF Symbols 图标。")
                }
                var color = args["colorHex"] as? String ?? original?.colorHex
                if color == "" { color = nil }
                if let color, args["colorHex"] != nil, color.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) == nil {
                    throw NotesPluginPanelError("分类颜色请用 #RRGGBB。")
                }
                let saved = try await index.saveCategory(id: original?.id, parent: parent, name: name, icon: icon, color: color)
                change = saved.0
                response["categoryID"] = saved.1.uuidString
                response["name"] = name
            case "move":
                let moving = try category("categoryID")
                change = try await index.moveCategory(moving, to: target())
            case "reorder":
                let moving = try category("categoryID")
                let before = args["beforeID"] == nil ? nil : try category("beforeID")
                change = try await index.reorderCategory(moving, before: before, in: tree.categories[moving]?.parentID)
            case "assign":
                let selected = try selectedItems()
                let parent = try target()
                let moved = selected.filter { tree.files[$0]?.categoryID != parent }
                change = moved.isEmpty ? nil : try await index.move(moved, to: parent)
                response["moved"] = moved.count
                response["alreadyAssigned"] = selected.count - moved.count
            case "remove_category":
                let selected = try category("categoryID")
                let branch = library.removal(for: NotesSelection(categories: [selected]))
                guard branch.categories.isSubset(of: visible) else {
                    throw NotesPluginPanelError("该分类含隐藏的旧索引记录，请在侧栏中确认。")
                }
                change = try await index.remove(NotesSelection(categories: branch.categories), unassign: branch.files)
                response["removedCategories"] = branch.categories.count
                response["unassigned"] = branch.files.count
            case "add_shortcut":
                guard let from = args["sourceWorkspace"] as? String, let path = args["path"] as? String,
                      let root = group.members.compactMap(\.workspace).first(where: { WorkspaceGroup.key($0) == from }) else {
                    throw NotesPluginPanelError("仅能添加已授权目录内的原文件入口。")
                }
                let url = try WorkspaceFileRequest("workspace_read", ["path": path]).resolve(root)
                try NotesLibrary.validateOriginal(url)
                guard library.sidebarEntry(for: url) == nil else { throw NotesPluginPanelError("该文件已在侧栏中。") }
                change = try await index.addShortcut(url, to: target())
                response["itemID"] = change?.saved.files.first?.id.uuidString
            case "remove_shortcuts":
                let selected = try selectedItems()
                guard selected.allSatisfy({ tree.files[$0]?.isShortcut == true }) else {
                    throw NotesPluginPanelError("只能移除入口，不能用这个操作删除文件。")
                }
                change = try await index.remove(NotesSelection(files: selected))
                response["removedShortcuts"] = selected.count
            case "expand", "collapse":
                let selected = args["categoryID"] as? String == "root" ? nil : try category("categoryID")
                group.disclosure = .init(owner: library.workspaceID, category: selected, expand: op == "expand",
                                         recursive: args["recursive"] as? Bool ?? false)
                change = nil
            default:
                throw NotesPluginPanelError("不支持该侧栏操作。")
            }
            return (change, response)
        }
    }
}
