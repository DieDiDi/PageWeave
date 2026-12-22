import AppKit
import CategoryUI
import MdAICore
import SwiftUI
import UniformTypeIdentifiers

struct NotesFileSidebar: View {
    @ObservedObject var library: NotesLibrary
    let isVisible: Bool
    @Binding var selectedCategory: UUID?
    let activeFile: URL?
    let importing: Bool
    let importFeedback: NotesImportFeedback?
    let onOpen: (NoteItem) -> Void
    let onAdd: (UUID?, Bool) -> Void
    let onDrop: ([URL], UUID?) -> Bool
    let onWorkspace: (WorkspaceAction) -> Void
    let onFileAction: (WorkspaceFileAction) -> Void
    let actionsDisabled: Bool
    var group: WorkspaceGroup? = nil
    var groupRevisions: [Int] = []
    var disclosure: WorkspaceGroup.Disclosure? = nil
    var onSelectedURLs: ([URL]) -> Void = { _ in }
    var onSelectedFiles: ([UUID]) -> Void = { _ in }
    @AppStorage("notes.categorySameLevelOnly") private var categorySameLevelOnly = false
    @State private var editing: Edit?

    private struct Edit: Identifiable {
        let id = UUID()
        var category: NoteCategory?
        var parent: NoteCategory?
    }

    private var canEditLibrary: Bool { library.isLoaded && !importing }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Spacer(minLength: 64)
                workspaceMenu
                Button { onWorkspace(.open) } label: {
                    Image(systemName: "folder.badge.plus").frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .disabled(actionsDisabled || importing)
                .help("添加工作目录…")
                .accessibilityLabel("添加工作目录")
            }
            .padding(.horizontal, 12)
            .frame(height: 34)

            Divider().padding(.horizontal, 12)

            HStack(spacing: 4) {
                Toggle(isOn: $categorySameLevelOnly) {
                    Label("锁定层级", systemImage: categorySameLevelOnly ? "lock.fill" : "lock.open")
                }
                .toggleStyle(.button)
                .controlSize(.small)
                .help("锁定后，拖动分类只会调整同级顺序")
                Spacer()
                Button { onFileAction(.create) } label: {
                    Image(systemName: "doc.badge.plus")
                        .font(.system(size: 13, weight: .medium))
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canEditLibrary || library.workspace == nil)
                .accessibilityLabel("新建 Markdown")
                .help("新建 Markdown")
                if library.workspace != nil {
                    Button { onWorkspace(.refresh) } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 13, weight: .medium))
                            .frame(width: 22, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEditLibrary || actionsDisabled)
                    .accessibilityLabel("刷新工作目录")
                    .help("刷新工作目录")
                }
                Menu {
                    if library.workspace != nil {
                        Button("新建 Markdown…") { onFileAction(.create) }
                        Button("新建 HTML…") { onFileAction(.createHTML) }
                    }
                    Button("打开原文件…", systemImage: "link") { onFileAction(.openOriginal(selectedCategory)) }
                        .disabled(actionsDisabled)
                    Button(library.workspace == nil ? "添加文件…" : "导入文件…") { onAdd(selectedCategory, false) }
                    Button("添加文件夹…") { onAdd(selectedCategory, true) }
                    Button("新建分类…") { editing = Edit() }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 13, weight: .medium))
                        .frame(width: 22, height: 24)
                        .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .disabled(!canEditLibrary)
                .accessibilityLabel("添加")
                .help("打开原文件、导入副本或新建分类")
            }
            .padding(.horizontal, 12)
            .frame(height: 33)

            NotesOutline(sidebar: self, categorySameLevelOnly: categorySameLevelOnly,
                         revision: groupRevisions.reduce(library.revision, &+))
            Divider()
            Button { onWorkspace(.open) } label: {
                Label("添加工作目录…", systemImage: "folder.badge.plus")
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 13).padding(.vertical, 9).contentShape(Rectangle())
            }
            .buttonStyle(.plain).foregroundStyle(Color.accentColor)
            .disabled(actionsDisabled || importing)
            .help("可多选。笔记 Agent 自动获得所添加目录和子目录的文件读写权限。")
            if importing || importFeedback != nil {
                Divider()
                HStack(spacing: 7) {
                    if importing { ProgressView().controlSize(.small) }
                    Text(importing ? "正在导入…" : (importFeedback?.message ?? ""))
                        .lineLimit(2)
                    Spacer(minLength: 0)
                }
                .font(.caption).foregroundStyle(.secondary)
                .padding(.horizontal, 10).padding(.vertical, 7)
            }
        }
        .background(.background)
        .sheet(item: $editing) { edit in
            CategoryEditor(title: edit.category != nil ? "编辑分类" : "新建分类",
                subtitle: edit.parent.map { "在「\($0.name)」下新建子分类" }, context: .projects,
                name: edit.category?.name ?? "", icon: edit.category?.icon,
                colorHex: edit.category?.colorHex, confirmTitle: edit.category == nil ? "创建" : "保存") { name, artwork in
                guard let id = await library.saveCategory(id: edit.category?.id, parentID: edit.parent?.id,
                    name: name, icon: artwork.icon, colorHex: artwork.colorHex) else { return false }
                selectedCategory = id
                return true
            }
        }
    }

    private var workspaceMenu: some View {
        let name = "工作目录"
        return Menu {
            Button("添加工作目录…") { onWorkspace(.open) }
            if let active = library.workspace {
                Text("新建和导入到 · " + (group?.title(for: active) ?? active.lastPathComponent))
            }
            if let group {
                ForEach(group.members.compactMap(\.workspace), id: \.path) { root in
                    Menu(group.title(for: root)) {
                        Button("设为新建和导入位置") { onWorkspace(.focus(root)) }
                        Button("在访达中显示") { NSWorkspace.shared.open(root) }
                        Button("移除工作目录…") { onWorkspace(.remove(root)) }
                    }
                }
                ForEach(group.unavailable, id: \.self) { path in
                    Button("移除不可用目录 · " + path) { onWorkspace(.remove(URL(fileURLWithPath: path))) }
                }
            }
            Divider()
            if library.workspace != nil {
                Button("撤销上轮 AI 分类整理", systemImage: "arrow.uturn.backward") { onWorkspace(.undoSidebar) }
                Button("刷新全部工作目录") { onWorkspace(.refresh) }
            }
            Button("复制旧库到工作目录…") { onWorkspace(.migrate) }
        } label: {
            Label {
                Text(name)
                    .lineLimit(1)
                    .truncationMode(.tail)
            } icon: {
                Image(systemName: "folder")
            }
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.visible)
        .controlSize(.small)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 4)
        .frame(height: 24)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 6))
        .disabled(actionsDisabled || importing)
        .accessibilityLabel("工作目录，\(name)")
        .help(library.workspace?.path ?? "添加或管理工作目录")
    }

    func menu(file: NoteItem? = nil, category: NoteCategory? = nil, batch: NotesSelection? = nil,
              moveMenu: NSMenu? = nil,
              onRemove: @escaping (NotesSelection) -> Void = { _ in }) -> NSMenu {
        let menu = NSMenu()
        func add(_ title: String, enabled: Bool = true, _ action: @escaping () -> Void) {
            let item = NotesMenuItem(title: title, action: #selector(NotesMenuItem.run), keyEquivalent: "")
            item.target = item
            item.handler = action
            item.isEnabled = enabled
            menu.addItem(item)
        }
        menu.autoenablesItems = false
        if let moveMenu {
            let item = NSMenuItem(title: "移动到", action: nil, keyEquivalent: "")
            item.submenu = moveMenu
            menu.addItem(item)
            menu.addItem(.separator())
        }
        if let batch {
            if library.workspace == nil {
                add("移除所选项目…") { onRemove(batch) }
            } else {
                let shortcuts = batch.files.filter { library.filesByID[$0]?.isShortcut == true }
                let copies = batch.files.subtracting(shortcuts)
                if !shortcuts.isEmpty {
                    add("移除所选入口…", enabled: canEditLibrary && !actionsDisabled) {
                        onRemove(NotesSelection(files: shortcuts))
                    }
                }
                if !copies.isEmpty {
                    add("删除所选文件…", enabled: canEditLibrary && !actionsDisabled) {
                        onFileAction(.trash(copies))
                    }
                }
                if !batch.categories.isEmpty {
                    add("删除所选分类…", enabled: canEditLibrary) {
                        onRemove(NotesSelection(categories: batch.categories))
                    }
                }
            }
        } else if let file {
            add("在访达中显示") { NSWorkspace.shared.activateFileViewerSelecting([file.fileURL]) }
            if file.isShortcut {
                add("导入副本到工作目录", enabled: library.workspace != nil && canEditLibrary && !actionsDisabled) {
                    onFileAction(.importShortcut(file))
                }
            } else if library.workspace != nil {
                add("改名…") { onFileAction(.rename(file)) }
                add("删除库内文件…", enabled: canEditLibrary && !actionsDisabled) {
                    onFileAction(.trash([file.id]))
                }
                return menu
            }
            add(file.isShortcut ? "重新定位原文件…" : "重新定位文件…", enabled: canEditLibrary && !actionsDisabled) {
                let panel = NSOpenPanel()
                if file.isShortcut {
                    panel.allowedContentTypes = NotesLibrary.originalExtensions.compactMap { UTType(filenameExtension: $0) }
                }
                panel.canChooseDirectories = false
                panel.prompt = "重新定位"
                if panel.runModal() == .OK, let url = panel.url { Task { await library.relocate(file.id, to: url) } }
            }
            add("移除入口…", enabled: canEditLibrary && !actionsDisabled) { onRemove(NotesSelection(files: [file.id])) }
        } else {
            add("打开原文件…", enabled: canEditLibrary && !actionsDisabled) { onFileAction(.openOriginal(category?.id)) }
            add(library.workspace == nil ? "添加文件…" : "导入文件…", enabled: !importing) { onAdd(category?.id, false) }
            add("添加文件夹…", enabled: !importing) { onAdd(category?.id, true) }
            if let category {
                add("新建子分类…") { editing = Edit(parent: category) }
                add("编辑分类…") { editing = Edit(category: category) }
                menu.addItem(.separator())
                add("删除分类…") { onRemove(NotesSelection(categories: [category.id])) }
            } else {
                add("新建分类…") { editing = Edit() }
            }
        }
        return menu
    }

    func confirmRemoval(_ selection: NotesSelection, in window: NSWindow?) {
        guard let window else { return }
        let inWorkspace = library.workspace != nil
        if inWorkspace, !selection.files.allSatisfy({ library.filesByID[$0]?.isShortcut == true }) { return }
        let confirmed = library.removal(for: selection)
        guard !confirmed.isEmpty else { return }

        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "移除笔记入口或分类？"
        if let id = selection.categories.first, selection.categories.count == 1, selection.files.isEmpty,
           let category = library.categoriesByID[id] {
            alert.messageText = "删除分类「\(category.name)」？"
        } else if let id = selection.files.first, selection.files.count == 1, selection.categories.isEmpty,
                  let file = library.filesByID[id] {
            alert.messageText = "移除「\(file.name)」的入口？"
        }
        var summary: [String] = []
        if !confirmed.categories.isEmpty { summary.append("\(confirmed.categories.count) 个分类") }
        let removedFiles = confirmed.files.filter { selection.files.contains($0) || library.filesByID[$0]?.isShortcut == false }
        if !removedFiles.isEmpty { summary.append("\(removedFiles.count) 个笔记入口") }
        if selection.categories.isEmpty {
            alert.informativeText = "仅移除侧栏中的 \(confirmed.files.count) 个入口。原文件和已导入的副本都会保留。"
        } else if inWorkspace {
            if selection.categories.count > 1 { alert.messageText = "删除所选分类？" }
            alert.informativeText = "将删除 \(confirmed.categories.count) 个分类。分类中的文件和入口会回到侧栏的未分类列表。"
        } else {
            alert.informativeText = "将移除\(summary.joined(separator: "和"))。磁盘上的原文件会保留。"
        }
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: confirmed.categories.isEmpty ? "移除" : "删除").keyEquivalent = ""
        alert.beginSheetModal(for: window) { response in
            guard response == .alertSecondButtonReturn else { return }
            Task { @MainActor in
                let categories = library.categoriesByID
                guard await library.remove(selection, confirmed: confirmed) else { return }
                var resolved = selectedCategory
                var visited = Set<UUID>()
                while let id = resolved, confirmed.categories.contains(id), visited.insert(id).inserted {
                    resolved = categories[id]?.parentID
                }
                if let id = resolved, library.categoriesByID[id] == nil { resolved = nil }
                if selectedCategory != resolved { selectedCategory = resolved }
            }
        }
    }
}

final class NotesMenuItem: NSMenuItem {
    var handler: (() -> Void)?
    @objc func run() { handler?() }
}

enum WorkspaceAction {
    case open, migrate, refresh, undoSidebar, remove(URL), focus(URL)
}

enum WorkspaceFileAction {
    case openOriginal(UUID?), importShortcut(NoteItem)
    case create, createHTML
    case rename(NoteItem)
    case trash(Set<UUID>)
}
