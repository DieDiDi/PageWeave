import AppKit
import CryptoKit
import SwiftUI
import UniformTypeIdentifiers
import NotesContentFeature

struct NotesImportFeedback: Identifiable {
    let id = UUID()
    let target: UUID?
    let result: NotesImportResult
    let message: String
}

public struct NotesManagerView: View {
    @ObservedObject private var group = WorkspaceGroup.shared
    private var library: NotesLibrary { group.active }
    @StateObject private var pluginCatalog = NotesPluginCatalog()
    @ObservedObject private var editor = PageWorkspace.shared
    @StateObject private var previewDrag = PreviewDrag()
    @State private var openedPlugins: [String: OpenedPlugin] = [:]
    @State private var activePluginIDs: [NotesPluginSlot: String] = [:]
    @State private var pluginPageVisible = false
    @State private var pluginError: String?
    @State private var agentTurns = AgentEditTurns()
    @State private var selectedCategory: UUID?
    @State private var selectedSidebarFiles: [URL] = []
    @State private var pendingFile: URL?
    @State private var pendingTool: WorkspaceTool?
    @State private var changingDocument = false
    @State private var refreshingWorkspace = false
    @State private var importing = false
    @State private var importFeedback: NotesImportFeedback?
    @State private var tabStripOffset: CGFloat = 0
    private let launcher = NotesWindowLauncher()
    private let pluginRailWidth: CGFloat = 34
    private let isVisible: Bool
    private let closeRequest: UUID?

    private struct OpenedPlugin {
        let plugin: NotesPlugin
        let controller: NotesPluginPanelController
        let files: NotesPluginFiles
        let selectionOwner: UUID
    }

    private enum WorkspaceTool: Equatable {
        case extensions, settings, reload

        var progressTitle: LocalizedStringKey {
            switch self {
            case .extensions: "正在打开扩展市场…"
            case .settings: "正在打开笔记设置…"
            case .reload: "正在重载编辑器…"
            }
        }
    }

    public init(isVisible: Bool = true, closeRequest: UUID? = nil) {
        self.isVisible = isVisible
        self.closeRequest = closeRequest
    }

    init(workspace: PageWorkspace, group: WorkspaceGroup) {
        self.init()
        _editor = ObservedObject(wrappedValue: workspace)
        _group = ObservedObject(wrappedValue: group)
    }
    private var busy: Bool {
        !group.ready || pendingFile != nil || pendingTool != nil || changingDocument || refreshingWorkspace ||
            editor.reloading || editor.switchingPreviewDocument
    }

    private var progressTitle: LocalizedStringKey? {
        if let pendingTool { return pendingTool.progressTitle }
        if pendingFile != nil || editor.switchingPreviewDocument { return "正在打开笔记…" }
        if editor.reloading { return WorkspaceTool.reload.progressTitle }
        return nil
    }

    private var minimumDocumentWidth: CGFloat {
        if activePluginIDs.values.contains("notes-agent") { return 0 }
        return activePluginIDs.count == 2 ? 230 : 270
    }

    private var minimumContentWidth: CGFloat {
        let panels = activePluginIDs.values.reduce(CGFloat.zero) { $0 + NotesPlugin.panelWidths(for: $1).lowerBound + 1 }
        return max(400, pluginRailWidth + 1 + minimumDocumentWidth + panels)
    }

    public var body: some View {
        HSplitView {
            NotesFileSidebar(library: library, isVisible: isVisible, selectedCategory: $selectedCategory,
                             activeFile: editor.showsDocument ? editor.document?.file : nil,
                             importing: importing, importFeedback: importFeedback,
                             onOpen: { openFile($0.fileURL, shortcut: $0.isShortcut) }, onAdd: chooseItems, onDrop: receiveFiles,
                             onWorkspace: manageWorkspace, onFileAction: manageFile,
                             actionsDisabled: busy, group: group, groupRevisions: group.visible.map(\.revision), disclosure: group.disclosure, onSelectedURLs: { ids in
                                 guard ids != selectedSidebarFiles else { return }
                                 selectedSidebarFiles = ids
                                 notifyVisiblePlugins()
                             })
                .frame(minWidth: 220, idealWidth: 265, maxWidth: 360)
                .ignoresSafeArea(.container, edges: .top)
            content
                .frame(minWidth: minimumContentWidth, maxWidth: .infinity)
                .ignoresSafeArea(.container, edges: .top)
                .layoutPriority(1)
        }
        .task {
            await group.load()
            editor.materializeLinkedFile = { [group] file in
                await (group.owner(of: file) ?? group.active).materializeLinkedFile(file)
            }
            editor.didFollowLocalFile = { [group] file in
                let library = group.owner(of: file) ?? group.active
                group.focus(library)
                guard (try? NotesLibrary.validateOriginal(file)) != nil else { return }
                await library.rememberOriginal(file, to: nil, in: library.workspaceID)
            }
            refreshPlugins()
        }
        .onChange(of: isVisible, initial: true) { _, visible in
            pluginPageVisible = visible
            if visible { notifyVisiblePlugins() }
        }
        .onReceive(editor.pluginContextChanges) { _ in
            notifyVisiblePlugins()
        }
        .onChange(of: busy) { _, working in
            if !working { notifyVisiblePlugins() }
        }
        .onDisappear {
            for id in Array(openedPlugins.keys) { stopPlugin(id) }
        }
        .onChange(of: closeRequest) { _, request in
            guard request != nil, isVisible, let file = editor.document?.file else { return }
            closeTab(file)
        }
        .onChange(of: editor.document?.file) { _, file in
            if let file, let owner = group.owner(of: file), owner !== library {
                group.focus(owner)
                selectedCategory = nil
            }
        }
        .alert("笔记", isPresented: Binding(get: { group.error != nil || library.error != nil },
            set: { if !$0 { group.error = nil; library.error = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(group.error ?? library.error ?? "") }
        .alert("笔记插件", isPresented: Binding(get: { pluginError != nil },
            set: { if !$0 { pluginError = nil } })) {
            Button("好", role: .cancel) {}
        } message: { Text(pluginError ?? "") }
    }

    private var content: some View {
        VStack(spacing: 0) {
            workspaceToolbar
            Divider()
            HStack(spacing: 0) {
                pluginRail
                Divider()
                HSplitView {
                    pluginPanel(in: .left)
                    documentContent.frame(minWidth: minimumDocumentWidth, maxWidth: .infinity)
                        .clipped()
                        .layoutPriority(1)
                    pluginPanel(in: .right)
                }
            }
        }
    }

    @ViewBuilder
    private func pluginPanel(in slot: NotesPluginSlot) -> some View {
        if let id = activePluginIDs[slot], let panel = openedPlugins[id] {
            NotesPluginPanel(plugin: panel.plugin, controller: panel.controller,
                             onClose: { hidePlugin(id) }, onReload: { reloadPlugin(id) })
                .id(id)
        }
    }

    private var documentContent: some View {
        let showsEditor = !editor.documents.isEmpty || editor.loadingView != nil
        return ZStack {
            if !showsEditor {
                ContentUnavailableView {
                    Label("PageWeave", systemImage: "chevron.left.forwardslash.chevron.right")
                } description: {
                    Text("打开 Markdown 或 HTML 文档，使用笔记 Agent 编辑。")
                } actions: {
                    Button("打开文件…") { openDocument(selectedCategory) }
                        .disabled(busy)
                }
            }
            if showsEditor {
                PreviewBoard(workspace: editor, drag: previewDrag, visible: isVisible) { slot in
                    openDocument(selectedCategory, addingPreview: true, target: slot)
                } failure: { error in
                    library.error = error.localizedDescription
                }
                .accessibilityHidden(!isVisible)
            }
            if let progressTitle, editor.documents.isEmpty {
                ProgressView(progressTitle)
                    .padding(16)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var pluginRail: some View {
        VStack(spacing: 0) {
            ScrollView(.vertical, showsIndicators: false) {
                VStack(spacing: 3) {
                    ForEach(pluginCatalog.plugins) { plugin in
                        let selected = activePluginIDs[plugin.slot] == plugin.id
                        Button {
                            if selected { hidePlugin(plugin.id) } else { openPlugin(plugin) }
                        } label: {
                            Label {
                                Text(plugin.name)
                            } icon: {
                                NotesPluginIcon(plugin: plugin, size: 23)
                            }
                            .labelStyle(.iconOnly)
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(selected ? Color.accentColor : Color.secondary)
                            .frame(width: 28, height: 28)
                            .background(selected ? Color.accentColor.opacity(0.14) : Color.clear,
                                        in: RoundedRectangle(cornerRadius: 6))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .help(plugin.name)
                        .contextMenu {
                            Button("在访达中显示", systemImage: "folder") {
                                NSWorkspace.shared.activateFileViewerSelecting([plugin.directory])
                            }
                            if openedPlugins[plugin.id] != nil {
                                Button("退出插件", systemImage: "stop.circle") { stopPlugin(plugin.id) }
                            }
                        }
                    }
                }
                .padding(.vertical, 5)
                .frame(maxWidth: .infinity)
            }
            Menu {
                Button("添加插件目录…", systemImage: "folder.badge.plus") { choosePluginDirectory() }
                Button("打开插件文件夹", systemImage: "folder") { revealPluginsDirectory() }
                Button("重新扫描插件", systemImage: "arrow.clockwise") { refreshPlugins() }
                if !pluginCatalog.registeredDirectories.isEmpty {
                    Menu("移除目录链接") {
                        ForEach(pluginCatalog.registeredDirectories, id: \.self) { directory in
                            Button(directory.lastPathComponent) {
                                pluginCatalog.removeDirectory(directory)
                                reconcilePlugins()
                            }
                        }
                    }
                }
                if !pluginCatalog.problems.isEmpty {
                    Button("查看加载错误", systemImage: "exclamationmark.circle") {
                        pluginError = pluginCatalog.problems.map {
                            "\($0.directory.lastPathComponent)  \($0.message)"
                        }.joined(separator: "\n")
                    }
                }
            } label: {
                Label("管理笔记插件", systemImage: "puzzlepiece.extension")
                    .labelStyle(.iconOnly)
                    .frame(width: 23, height: 28)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .help("管理笔记插件")
            .padding(.bottom, 5)
        }
        .frame(width: pluginRailWidth)
        .frame(maxHeight: .infinity)
        .background(.bar)
    }

    private var workspaceToolbar: some View {
        HStack(spacing: 8) {
            if editor.documents.isEmpty {
                Spacer(minLength: 0)
            } else {
                GeometryReader { geometry in
                    tabStrip(availableWidth: geometry.size.width)
                }
                .frame(height: 38)
                .layoutPriority(1)
            }
            if let progressTitle, !editor.documents.isEmpty {
                ProgressView().controlSize(.small).accessibilityLabel(progressTitle)
            }
            if editor.documents.contains(where: \.supportsPreview) {
                PreviewLayoutTools(workspace: editor) { choice in
                    changePreviews { try await editor.arrange(choice) }
                } add: { file in
                    changePreviews { try await editor.showPreview(file) }
                } open: {
                    openDocument(selectedCategory, addingPreview: true)
                }
                .disabled(busy)
                Divider().frame(height: 15)
            }
            if editor.document?.supportsPreview == true {
                Picker("显示方式", selection: Binding(get: { editor.editingSource }, set: setSource)) {
                    Text("预览").tag(false)
                    Text("源码").tag(true)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .fixedSize()
                .disabled(busy || editor.editMode)
                .help(editor.editMode ? "退出编辑模式后可切换预览和源码" : "切换预览或源码")
                Button { setEditMode(!editor.editMode) } label: {
                    Label(editor.editMode ? "退出编辑" : "编辑模式",
                          systemImage: editor.editMode ? "checkmark" : "pencil.line")
                }
                .buttonStyle(WorkspaceToolStyle(isSelected: editor.editMode))
                .fixedSize()
                .disabled(busy)
                .accessibilityAddTraits(editor.editMode ? .isSelected : [])
                .accessibilityLabel(editor.editMode ? "退出编辑模式" : "编辑模式")
                .help(editor.editMode ? "收起源码，保留预览布局" : "在预览右侧显示当前文档的源码")
                Divider().frame(height: 15)
            }
            Button { openDocument(selectedCategory) } label: {
                Image(systemName: "folder")
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .help("打开原文件并保留侧栏入口（⌘O）")
            .accessibilityLabel("打开原文件")
            .keyboardShortcut("o", modifiers: .command)
            if editor.document?.html == true {
                Button {
                    if editor.dirty {
                        let alert = NSAlert()
                        alert.messageText = "放弃未保存的修改，从磁盘重新载入 HTML？"
                        alert.addButton(withTitle: "取消")
                        alert.addButton(withTitle: "重新载入")
                        guard alert.runModal() == .alertSecondButtonReturn else { return }
                    }
                    changingDocument = true
                    Task {
                        defer { changingDocument = false }
                        do { try await editor.reloadHTML() }
                        catch { library.error = error.localizedDescription }
                    }
                } label: { Image(systemName: "arrow.clockwise") }
                .help("从磁盘重新载入")
                .disabled(busy)
                .buttonStyle(.plain)
                Button {
                    Task {
                        do { try await editor.ensureCurrentFileSaved() }
                        catch { library.error = error.localizedDescription }
                    }
                } label: {
                    Label(editor.dirty ? "保存" : "已保存", systemImage: "square.and.arrow.down")
                }
                .keyboardShortcut("s", modifiers: .command)
                .buttonStyle(WorkspaceToolStyle(isSelected: editor.dirty))
                .disabled(busy)
                .padding(.trailing, 10)
            } else {
                workspaceTools.disabled(busy).padding(.trailing, 10)
            }
        }
        .controlSize(.small)
        .frame(height: 44)
        .background(.bar)
    }

    private func tabStrip(availableWidth: CGFloat) -> some View {
        let documents = editor.documents
        let tabWidth = min(180, max(110, floor((availableWidth + 1) / CGFloat(max(1, documents.count))) - 1))
        let stride = tabWidth + 1
        let contentWidth = stride * CGFloat(documents.count) - 1
        let overflows = contentWidth > availableWidth + 0.5
        let viewport = max(1, availableWidth - (overflows ? 44 : 0))
        let offset = max(0, min(tabStripOffset, contentWidth - viewport))
        return ScrollViewReader { scroll in
            HStack(spacing: 0) {
                if overflows {
                    tabArrow("向左滚动标签", symbol: "chevron.left", enabled: offset > 1) {
                        let index = max(0, Int(ceil(offset / stride)) - 1)
                        if documents.indices.contains(index) { scroll.scrollTo(documents[index].id, anchor: .leading) }
                    }
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 1) {
                        ForEach(documents) { document in
                            tab(document)
                                .frame(width: tabWidth)
                                .id(document.id)
                        }
                    }
                    .background { TabScrollObserver { tabStripOffset = $0 } }
                }
                .clipped()
                if overflows {
                    tabArrow("向右滚动标签", symbol: "chevron.right", enabled: offset + viewport < contentWidth - 1) {
                        let index = min(documents.count - 1, Int(floor((offset + viewport + 1) / stride)))
                        if documents.indices.contains(index) { scroll.scrollTo(documents[index].id, anchor: .trailing) }
                    }
                }
            }
            .onChange(of: editor.document?.id, initial: true) { _, id in
                if let id { scroll.scrollTo(id) }
            }
            .onChange(of: viewport) { _, _ in
                if let id = editor.document?.id { scroll.scrollTo(id) }
            }
        }
    }

    private func tabArrow(_ title: String, symbol: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 11, weight: .medium))
                .frame(width: 22, height: 34)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(enabled ? Color.primary : Color.secondary.opacity(0.45))
        .accessibilityLabel(title)
        .help(title)
        .disabled(!enabled)
    }

    private var workspaceTools: some View {
        HStack(spacing: 5) {
            Button { runTool(.extensions) } label: {
                Label("扩展市场", systemImage: "puzzlepiece.extension")
                    .labelStyle(.iconOnly)
            }
            .buttonStyle(WorkspaceToolStyle(isSelected: editor.extensionManagerVisible))
            .accessibilityAddTraits(editor.extensionManagerVisible ? .isSelected : [])
            .help(editor.extensionManagerVisible ? "显示扩展市场窗口" : "打开 Yank Note 扩展市场")

            Menu {
                Button("笔记设置…", systemImage: "gearshape") { runTool(.settings) }
                Button("重载笔记编辑器", systemImage: "arrow.clockwise") { runTool(.reload) }
            } label: {
                Label("笔记设置", systemImage: "gearshape")
                    .labelStyle(.iconOnly)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .help("笔记设置与重载")
        }
        .fixedSize()
    }

    private struct WorkspaceToolStyle: ButtonStyle {
        @Environment(\.isEnabled) private var isEnabled
        var isSelected = false

        func makeBody(configuration: Configuration) -> some View {
            let highlighted = isSelected || configuration.isPressed
            configuration.label
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(isSelected ? Color.accentColor : Color.primary)
                .padding(.horizontal, 7)
                .frame(minHeight: 25)
                .background(highlighted ? Color.accentColor.opacity(0.13) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 6))
                .contentShape(RoundedRectangle(cornerRadius: 6))
                .opacity(isEnabled ? 1 : 0.45)
        }
    }

    private var referencePanel: NotesPluginPanelController? {
        let id = "notes-agent"
        guard activePluginIDs[.left] == id, isBundledAgent(id),
              let controller = openedPlugins[id]?.controller, !controller.isLoading else { return nil }
        return controller
    }

    private func tab(_ document: PageWorkspace.Tab) -> some View {
        let active = editor.document?.file == document.file
        return HStack(spacing: 6) {
            Button {
                if NSApp.currentEvent?.modifierFlags.contains(.command) == true,
                   document.supportsPreview, let panel = referencePanel {
                    panel.referenceDocument(Self.pluginDocumentID(document.file))
                } else {
                    openFile(document.file, existingTab: true)
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: document.html ? "chevron.left.forwardslash.chevron.right" : "doc.text")
                    Text(document.file.lastPathComponent)
                        .lineLimit(1).truncationMode(.tail)
                }
                    .font(.system(size: 14, weight: active ? .medium : .regular))
                    .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("切换标签 \(document.file.lastPathComponent)")
            .highPriorityGesture(previewDrag.gesture(document.file, enabled: document.supportsPreview))
            Button { closeTab(document.file) } label: {
                Image(systemName: "xmark").font(.system(size: 11, weight: .medium))
                    .frame(width: 26, height: 34).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("关闭标签 \(document.file.lastPathComponent)")
        }
        .disabled(busy)
        .padding(.leading, 12).padding(.trailing, 5)
        .frame(height: 38)
        .background(active ? Color(nsColor: .controlBackgroundColor) : Color.primary.opacity(0.035))
        .overlay(alignment: .bottom) { if active { Color.accentColor.frame(height: 2) } }
        .contextMenu {
            if document.supportsPreview && !editor.previews.files.contains(document.file) {
                Button("加入分屏预览", systemImage: "rectangle.split.2x1") {
                    changePreviews { try await editor.showPreview(document.file) }
                }
            }
            if document.supportsPreview, let panel = referencePanel {
                Button("引用到当前 AI 对话") { panel.referenceDocument(Self.pluginDocumentID(document.file)) }
            }
        }
        .help(document.file.path + (document.supportsPreview && referencePanel != nil ? "\n⌘ 点击加入当前 AI 对话" : ""))
    }

    private func openFile(_ file: URL, existingTab: Bool = false, shortcut: Bool = false) {
        guard !busy else { return }
        pendingFile = file
        Task {
            defer { pendingFile = nil }
            do {
                if existingTab || shortcut {
                    if shortcut { try NotesLibrary.validateOriginal(file) }
                    try await editor.open(file)
                } else {
                    if !group.members.isEmpty && group.owner(of: file) == nil { throw NotesIndexError("该文件已不在工作目录内。") }
                    try await launcher.open(file)
                }
            }
            catch { library.error = error.localizedDescription }
        }
    }

    private func importShortcut(_ entry: NoteItem) {
        let library = self.library
        guard !busy, !importing, library.workspace != nil else { return }
        changingDocument = true
        importing = true
        importFeedback = nil
        Task {
            defer {
                importing = false
                changingDocument = false
            }
            do {
                if editor.document?.file == entry.fileURL { try await editor.ensureCurrentFileSaved() }
                guard let result = await library.importShortcut(entry) else { return }
                importFeedback = NotesImportFeedback(target: entry.categoryID, result: result,
                                                     message: "已导入副本，原文件入口已保留")
                notifyVisiblePlugins()
            } catch { library.error = error.localizedDescription }
        }
    }

    private func openPlugin(_ plugin: NotesPlugin) {
        activePluginIDs[plugin.slot] = plugin.id
        if let panel = openedPlugins[plugin.id] {
            panel.controller.editorContextDidChange()
        } else {
            loadPlugin(plugin, controller: NotesPluginPanelController(), files: NotesPluginFiles(pluginID: plugin.id))
        }
    }

    private func hidePlugin(_ id: String) {
        guard let slot = openedPlugins[id]?.plugin.slot, activePluginIDs[slot] == id else { return }
        activePluginIDs.removeValue(forKey: slot)
    }

    private func invalidateAgentSelections() {
        agentTurns.releaseAll(editor: editor)
    }

    private func stopPlugin(_ id: String) {
        if id == "notes-agent" { invalidateAgentSelections() }
        hidePlugin(id)
        if let panel = openedPlugins.removeValue(forKey: id) {
            editor.invalidateScriptSelection(owner: panel.selectionOwner)
            panel.controller.stop()
        }
    }

    private func notifyVisiblePlugins() {
        guard pluginPageVisible else { return }
        for id in activePluginIDs.values {
            openedPlugins[id]?.controller.editorContextDidChange()
        }
    }

    private func refreshPlugins() {
        pluginCatalog.refresh()
        reconcilePlugins()
    }

    private func reconcilePlugins() {
        let selected = NotesPluginSlot.allCases.compactMap { activePluginIDs[$0] }
        let available = Dictionary(uniqueKeysWithValues: pluginCatalog.plugins.map { ($0.id, $0) })
        for (id, panel) in Array(openedPlugins) where panel.plugin != available[id] {
            stopPlugin(id)
        }
        for id in selected {
            guard let plugin = available[id], activePluginIDs[plugin.slot] == nil else { continue }
            openPlugin(plugin)
        }
    }

    private func reloadPlugin(_ id: String) {
        let oldController = openedPlugins[id]?.controller
        refreshPlugins()
        if let panel = openedPlugins[id], panel.controller === oldController {
            loadPlugin(panel.plugin, controller: panel.controller, files: panel.files)
        }
    }

    private func loadPlugin(_ plugin: NotesPlugin, controller: NotesPluginPanelController, files: NotesPluginFiles) {
        guard !controller.handlingRequest else { return }
        let id = plugin.id
        if id == "notes-agent" { invalidateAgentSelections() }
        if let oldPanel = openedPlugins[id] {
            editor.invalidateScriptSelection(owner: oldPanel.selectionOwner)
        }
        let owner = UUID()
        openedPlugins[id] = OpenedPlugin(plugin: plugin, controller: controller, files: files, selectionOwner: owner)
        controller.load(plugin) { request in
            try await performPluginRequest(request, from: id, owner: owner, files: files)
        }
    }

    private func canUsePlugin(_ id: String, owner: UUID) -> Bool {
        guard pluginPageVisible, let panel = openedPlugins[id], panel.selectionOwner == owner else { return false }
        return activePluginIDs[panel.plugin.slot] == id
    }

    private func choosePluginDirectory() {
        let panel = NSOpenPanel()
        panel.title = "添加笔记插件"
        panel.prompt = "添加"
        panel.message = "选择包含 manifest.json 的插件目录。"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try pluginCatalog.importDirectory(url)
            reconcilePlugins()
        } catch {
            pluginError = error.localizedDescription
        }
    }

    private func revealPluginsDirectory() {
        do {
            let directory = pluginCatalog.userDirectory
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            NSWorkspace.shared.open(directory)
        } catch {
            pluginError = error.localizedDescription
        }
    }

    private func isBundledAgent(_ id: String) -> Bool {
        guard id == "notes-agent", let plugin = openedPlugins[id]?.plugin,
              plugin.permissions.contains(.workspaceFiles), let resources = Bundle.main.resourceURL else { return false }
        return plugin.directory.path == resources.appendingPathComponent("Plugins/NotesAgent").resolvingSymlinksInPath().path
    }

    private var sidebarReferences: [URL] {
        var seen = Set<URL>()
        let urls = selectedSidebarFiles
            .filter { NotesLibrary.originalExtensions.contains($0.pathExtension.lowercased()) && seen.insert($0).inserted }
        return urls.count > 1 ? urls : []
    }

    private var sidebarItems: [[String: String]] {
        sidebarReferences.map { ["id": OpenDocumentReferences.id($0), "title": $0.lastPathComponent] }
    }

    private var workspaceInfo: [String: Any]? {
        guard group.ready else { return nil }
        let roots = group.roots
        var info: [String: Any] = ["roots": roots, "name": roots.compactMap { $0["name"] }.joined(separator: "、"),
                                  "path": roots.compactMap { $0["path"] }.joined(separator: "\n"), "id": group.generation]
        if sidebarReferences.isEmpty, let file = editor.document?.file { info["currentFile"] = group.reference(file) }
        return info
    }

    private func performPluginRequest(_ request: NotesPluginRequest, from id: String, owner: UUID,
                                      files: NotesPluginFiles) async throws -> [String: Any] {
        // A running Agent tab keeps its existing grants when the panel is hidden.
        // Do not issue a new grant from a hidden or replaced plugin.
        let continuation: Bool
        switch request {
        case .replaceSelection, .releaseSelection, .workspaceRequest, .getWorkspace:
            continuation = isBundledAgent(id) && openedPlugins[id]?.selectionOwner == owner
        default: continuation = false
        }
        guard continuation || canUsePlugin(id, owner: owner) else {
            if case .getActiveDocument = request { return ["document": NSNull()] }
            throw NotesPluginPanelError("请先打开插件侧栏。")
        }
        if continuation {
            while busy || importing {
                try await Task.sleep(for: .milliseconds(30))
                guard openedPlugins[id]?.selectionOwner == owner else { throw CancellationError() }
            }
        }
        switch request {
        case .getHostInfo:
            return [:]
        case .getWorkspace:
            guard isBundledAgent(id), !busy, !importing else { throw NotesPluginPanelError("工作目录暂不可用。") }
            var response: [String: Any] = ["sidebar": sidebarItems]
            response["workspace"] = workspaceInfo
            return response
        case .workspaceRequest(let session, let call):
            guard isBundledAgent(id), !busy, !importing else { throw NotesPluginPanelError("工作目录暂不可用。") }
            if call.mutatingFile { changingDocument = true }
            defer {
                if call.mutatingFile { changingDocument = false; notifyVisiblePlugins() }
            }
            var result = try await call.perform(id: session, group: group, editor: editor)
            if call.action == .categories, let selectedCategory, let tree = WorkspaceCategoryTree(library),
               tree.categories[selectedCategory] != nil,
               call.args["workspace"] == nil || call.args["workspace"] as? String == tree.key {
                result["selectedCategory"] = ["workspace": tree.key, "categoryID": selectedCategory.uuidString,
                                               "categoryPath": tree.path(selectedCategory)] as [String: Any]
            }
            if [.sidebar, .undo].contains(call.action), let selectedCategory, library.categoriesByID[selectedCategory] == nil {
                self.selectedCategory = nil
            }
            return result
        case .getSettings:
            return ["directory": files.directory.map { $0.path as Any } ?? NSNull()]
        case .chooseDirectory:
            let directory = try await files.chooseDirectory()
            return ["directory": directory.map { $0.path as Any } ?? NSNull()]
        case .createNote(let title, let markdown):
            let file = try await files.createNote(title: title, markdown: markdown, library: library)
            var result = ["name": file.lastPathComponent]
            guard !busy, canUsePlugin(id, owner: owner) else {
                result["warning"] = "文件已创建，可以从分类树打开。"
                return result
            }
            pendingFile = file
            defer { pendingFile = nil }
            do {
                try await launcher.open(file)
                if editor.document?.file == file, !editor.editMode {
                    try await editor.showSource(true)
                }
            } catch {
                result["warning"] = "文件已创建。打开或切换到源码时遇到问题：\(error.localizedDescription)"
            }
            return result
        case .getSelection(let scope):
            guard !busy else { throw NotesPluginPanelError("请等当前笔记切换完成后再读取编辑范围。") }
            let isolated = isBundledAgent(id)
            let selection: NotesContentController.PluginEditTarget
            if isolated {
                selection = try await agentTurns.capture(scope, editor: editor, group: group)
            } else {
                selection = try await editor.captureScriptSelection(scope: scope, owner: owner)
            }
            guard canUsePlugin(id, owner: owner) || (isolated && openedPlugins[id]?.selectionOwner == owner) else {
                if isolated { agentTurns.release(selection.token, editor: editor) }
                else { editor.invalidateScriptSelection(owner: owner) }
                throw NotesPluginPanelError("请先打开插件侧栏。")
            }
            var result: [String: Any] = ["text": selection.text, "token": selection.token,
                "documentID": Self.pluginDocumentID(selection.file), "selectionRevision": selection.revision,
                "scope": scope.rawValue]
            result["position"] = selection.position
            return result
        case .releaseSelection(let token):
            if isBundledAgent(id) { agentTurns.release(token, editor: editor) }
            else { editor.invalidateScriptSelection(owner: owner) }
            return [:]
        case .replaceSelection(let token, let text):
            if isBundledAgent(id) {
                try await agentTurns.replace(token, text: text, editor: editor, group: group)
            } else {
                guard !busy else { throw NotesPluginPanelError("请等当前笔记切换完成后再编辑。") }
                try await editor.replaceScriptSelection(token: token, text: text, owner: owner)
            }
            return ["applied": true]
        case .getOpenDocuments(let ids):
            guard isBundledAgent(id), !busy, !importing else { throw NotesPluginPanelError("请稍后再选择文档。") }
            let generation = group.generation
            let selection = sidebarReferences
            let result = try await OpenDocumentReferences.read(ids: ids, editor: editor, root: nil, sidebar: selection, group: group)
            guard canUsePlugin(id, owner: owner), group.generation == generation, selection == sidebarReferences else { throw CancellationError() }
            return ["documents": result]
        case .getActiveDocument:
            if isBundledAgent(id), !sidebarReferences.isEmpty {
                guard !busy, !importing else { throw NotesPluginPanelError("请稍后再选择文档。") }
                var response: [String: Any] = ["document": NSNull(), "sidebar": sidebarItems]
                response["workspace"] = workspaceInfo
                return response
            }
            var response = try await activeDocumentForPlugin(id, owner: owner)
            if isBundledAgent(id) { response["workspace"] = workspaceInfo }
            return response
        }
    }

    private func activeDocumentForPlugin(_ id: String, owner: UUID) async throws -> [String: Any] {
        let empty = ["document": NSNull()]
        guard !busy else { throw NotesPluginPanelError("请等笔记切换完成后再读取。") }
        let current = try await editor.activeDocumentSnapshot()
        guard !busy, canUsePlugin(id, owner: owner) else { throw CancellationError() }
        guard let snapshot = current else { return empty }
        var document: [String: Any] = [
            "id": Self.pluginDocumentID(snapshot.file),
            "title": snapshot.file.lastPathComponent,
            "text": snapshot.text,
            "editableSelection": snapshot.editableSelection,
            "canEditDocument": snapshot.canEditDocument,
            "canEditCursor": snapshot.canEditCursor
        ]
        if isBundledAgent(id) {
            document["relativePath"] = group.reference(snapshot.file)
        }
        document["selection"] = snapshot.selection
        document["selectionSource"] = snapshot.selectionSource
        document["previewUnmapped"] = snapshot.previewUnmapped
        document["selectionRevision"] = snapshot.selectionRevision
        document["documentRevision"] = snapshot.documentRevision
        document["cursorRevision"] = snapshot.cursorRevision
        document["cursor"] = snapshot.cursor
        return ["document": document]
    }

    private static func pluginDocumentID(_ file: URL) -> String {
        OpenDocumentReferences.id(file)
    }

    private func closeTab(_ file: URL) {
        guard !busy else { return }
        changingDocument = true
        Task {
            defer { changingDocument = false }
            do { try await editor.close(file) }
            catch { /* Yank Note retains the document and displays its save prompt. */ }
        }
    }

    private func setSource(_ source: Bool) {
        guard !busy, !editor.editMode else { return }
        changingDocument = true
        Task {
            defer { changingDocument = false }
            do { try await editor.showSource(source) }
            catch { library.error = error.localizedDescription }
        }
    }

    private func setEditMode(_ enabled: Bool) {
        guard !busy, editor.document?.supportsPreview == true else { return }
        changingDocument = true
        Task {
            defer { changingDocument = false }
            do { try await editor.setEditMode(enabled) }
            catch { library.error = error.localizedDescription }
        }
    }

    private func runTool(_ tool: WorkspaceTool) {
        guard !busy else { return }
        pendingTool = tool
        Task {
            defer { pendingTool = nil }
            do {
                switch tool {
                case .extensions: try await editor.openExtensions()
                case .settings: try await editor.openSettings()
                case .reload: try await editor.reloadEditor()
                }
            } catch {
                library.error = error.localizedDescription
            }
        }
    }

    private func changePreviews(_ work: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        Task { @MainActor in
            do { try await work() }
            catch is CancellationError { }
            catch { library.error = error.localizedDescription }
        }
    }

    private func openDocument(_ category: UUID?, addingPreview: Bool = false, target: UUID? = nil) {
        guard !busy, !importing else { return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = NotesLibrary.originalExtensions.compactMap { UTType(filenameExtension: $0) }
        panel.prompt = "打开原文件"
        panel.message = "直接编辑原文件，侧栏保留入口。需要副本时，右键入口选择「导入副本到工作目录」。"
        panel.allowsMultipleSelection = true
        guard panel.runModal() == .OK else { return }
        let urls = panel.urls
        pendingFile = urls.first
        Task {
            defer { pendingFile = nil }
            var errors: [String] = []
            for (index, url) in urls.enumerated() {
                pendingFile = url
                do {
                    try await editor.openOriginal(url, category: category, addingPreview: addingPreview,
                                                  target: index == 0 ? target : nil)
                }
                catch { errors.append(error.localizedDescription) }
            }
            if !errors.isEmpty { library.error = errors.joined(separator: "\n") }
        }
    }

    private func chooseItems(_ category: UUID?, directories: Bool) {
        guard library.isLoaded, !importing else { return }
        let panel = NSOpenPanel()
        panel.canChooseFiles = !directories
        panel.canChooseDirectories = directories
        panel.treatsFilePackagesAsDirectories = false
        panel.allowsMultipleSelection = true
        if let root = library.workspace { panel.message = "导入到 " + root.path }
        panel.prompt = directories ? "添加文件夹" : (library.workspace == nil ? "添加文件" : "导入文件")
        guard panel.runModal() == .OK else { return }

        importing = true
        importFeedback = nil
        Task { [library] in await submitImport(panel.urls, to: category, in: library) }
    }

    private func manageWorkspace(_ action: WorkspaceAction) {
        guard !busy, !importing else { return }
        switch action {
        case .undoSidebar:
            changingDocument = true
            Task {
                defer { changingDocument = false; notifyVisiblePlugins() }
                do {
                    _ = try await group.undoSidebar(turn: nil, generation: group.generation)
                    selectedCategory = nil
                } catch { group.error = error.localizedDescription }
            }
        case .refresh:
            refreshingWorkspace = true
            Task {
                defer { refreshingWorkspace = false; notifyVisiblePlugins() }
                for member in group.members {
                    guard let root = member.workspace else { continue }
                    await member.openWorkspace(root)
                    if let error = member.error { group.error = error }
                }
            }
        case .focus(let url):
            if let member = group.members.first(where: { $0.workspace == url }) {
                selectedCategory = nil
                group.focus(member)
            }
        case .remove(let url):
            let alert = NSAlert()
            alert.messageText = "移除工作目录「\(url.lastPathComponent)」？"
            let covered = group.members.compactMap(\.workspace).contains { root in
                (try? WorkspaceFiles.relative(url, in: root)) != nil && url.path != root.path
            }
            let access = covered ? "上级目录仍在列表中，Agent 仍可通过它访问此目录。" : "将收回此目录的授权。"
            alert.informativeText = url.path + "\n将关闭相关标签，保留磁盘上的文件、分类和入口。" + access
            alert.addButton(withTitle: "取消")
            alert.addButton(withTitle: "移除")
            guard alert.runModal() == .alertSecondButtonReturn else { return }
            changingDocument = true
            Task {
                defer { changingDocument = false; notifyVisiblePlugins() }
                do {
                    if let member = group.members.first(where: { $0.workspace?.path == url.path }) {
                        for tab in editor.documents.reversed() where group.owner(of: tab.file) === member ||
                            (member.sidebarEntry(for: tab.file) != nil && group.owner(of: tab.file) == nil) {
                            try await editor.close(tab.file)
                        }
                    }
                    await group.remove(path: url.path)
                    workspaceChanged()
                } catch { group.error = error.localizedDescription }
            }
        case .open, .migrate:
            let migrate: Bool
            if case .migrate = action { migrate = true } else { migrate = false }
            let panel = NSOpenPanel()
            panel.title = migrate ? "复制旧库到工作目录" : "添加工作目录"
            panel.message = "添加后，笔记 Agent 的所有对话都能查询、新建、修改和删除所选目录及子目录中的文件，包括隐藏文件。"
            panel.prompt = migrate ? "复制" : "添加"
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.canCreateDirectories = true
            panel.allowsMultipleSelection = !migrate
            guard panel.runModal() == .OK else { return }
            let urls = panel.urls
            changingDocument = true
            Task {
                defer { changingDocument = false; notifyVisiblePlugins() }
                var errors: [String] = []
                for url in urls {
                    do {
                        try await group.add(url)
                        if migrate { await group.active.migrateLegacy(to: url) }
                    } catch { errors.append(url.path + " · " + error.localizedDescription) }
                }
                workspaceChanged()
                if !errors.isEmpty { group.error = errors.joined(separator: "\n") }
            }
        }
    }

    private func workspaceChanged() {
        selectedCategory = nil
        selectedSidebarFiles = []
        importFeedback = nil
        invalidateAgentSelections()
    }

    private func manageFile(_ action: WorkspaceFileAction) {
        let library = self.library
        let category = selectedCategory
        guard !busy, !importing else { return }
        if case .openOriginal(let category) = action { openDocument(category); return }
        if case .importShortcut(let entry) = action { importShortcut(entry); return }
        if case .trash(let ids) = action {
            confirmTrash(ids)
            return
        }
        let renameTarget: NoteItem?
        if case .rename(let file) = action { renameTarget = file }
        else { renameTarget = nil }

        let alert = NSAlert()
        let field = NSTextField(string: "")
        field.frame = NSRect(x: 0, y: 0, width: 280, height: 24)
        let createHTML: Bool
        if case .createHTML = action { createHTML = true } else { createHTML = false }
        alert.messageText = renameTarget == nil ? (createHTML ? "新建 HTML" : "新建 Markdown") : "改名"
        if let root = library.workspace { alert.informativeText = root.path }
        field.stringValue = renameTarget?.fileURL.deletingPathExtension().lastPathComponent ?? "未命名"
        alert.addButton(withTitle: "确认")
        alert.addButton(withTitle: "取消")
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        changingDocument = true
        Task {
            defer { changingDocument = false }
            do {
                if let file = renameTarget {
                    let wasOpen = editor.documents.contains { $0.file == file.fileURL }
                    try await editor.close(file.fileURL)
                    let renamed = await library.rename(file.id, to: field.stringValue)
                    if wasOpen { try await editor.open(renamed ?? file.fileURL) }
                } else if let file = await library.createNote(named: field.stringValue, category: category, html: createHTML) {
                    try await editor.open(file)
                }
            } catch { library.error = error.localizedDescription }
            notifyVisiblePlugins()
        }
    }

    private func confirmTrash(_ ids: Set<UUID>) {
        let library = self.library
        guard let workspace = library.workspace, !ids.isEmpty else { return }
        let files = ids.compactMap { library.filesByID[$0] }
        guard files.count == ids.count, files.allSatisfy({ !$0.isShortcut }) else {
            library.error = "所选文件已变化，请重新选择。"
            return
        }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = files.count == 1 ? "删除库内文件「\(files[0].name)」？" : "删除所选的 \(files.count) 个文件？"
        alert.informativeText = workspace.path + "\n所选文件将移到废纸篓。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "移到废纸篓").keyEquivalent = ""
        guard alert.runModal() == .alertSecondButtonReturn else { return }

        changingDocument = true
        Task {
            defer { changingDocument = false }
            do {
                guard library.workspace == workspace,
                      files.allSatisfy({ library.filesByID[$0.id]?.fileURL == $0.fileURL }) else {
                    library.error = "所选文件已变化，请重新选择。"
                    return
                }
                let paths = Set(files.map(\.fileURL))
                let selectedTabs = editor.documents.map(\.file).filter { paths.contains($0) }
                let active = editor.document?.file
                if let active, paths.contains(active) { try await editor.ensureCurrentFileSaved() }
                for file in selectedTabs where file != active { try await editor.close(file) }
                if let active, paths.contains(active) { try await editor.close(active) }
                await library.trash(ids)
            } catch { library.error = error.localizedDescription }
            notifyVisiblePlugins()
        }
    }

    private func receiveFiles(_ urls: [URL], _ target: UUID?) -> Bool {
        guard isVisible, library.isLoaded, !importing, !urls.isEmpty else { return false }
        importing = true
        importFeedback = nil
        Task { [library] in await submitImport(urls, to: target, in: library) }
        return true
    }

    private func submitImport(_ urls: [URL], to target: UUID?, in library: NotesLibrary) async {
        defer { importing = false }
        guard !urls.isEmpty else {
            library.error = "无法读取拖入项目的路径。"
            return
        }
        guard let result = await library.importEntries(urls, to: target) else { return }
        if library.workspace != nil, urls.count == 1, result.duplicates == 1 {
            openFile(urls[0].resolvingSymlinksInPath().standardizedFileURL)
        }
        let skipped = result.skipped
        var parts: [String] = []
        if result.addedFiles > 0 { parts.append("新增 \(result.addedFiles) 个文件") }
        if result.createdCategories > 0 { parts.append("新增 \(result.createdCategories) 个分类") }
        if result.duplicates > 0 { parts.append("\(result.duplicates) 个文件已登记") }
        if skipped > 0 { parts.append("跳过 \(skipped) 项") }
        importFeedback = NotesImportFeedback(target: target, result: result,
            message: parts.isEmpty ? "没有新增入口" : parts.joined(separator: "，"))
    }
}

private struct TabScrollObserver: NSViewRepresentable {
    let onScroll: (CGFloat) -> Void

    func makeNSView(context: Context) -> OffsetView { OffsetView() }

    func updateNSView(_ view: OffsetView, context: Context) { view.onScroll = onScroll }

    final class OffsetView: NSView {
        var onScroll: ((CGFloat) -> Void)?
        private var observation: NSObjectProtocol?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let observation { NotificationCenter.default.removeObserver(observation) }
            observation = nil
            guard window != nil, let clip = enclosingScrollView?.contentView else { return }
            clip.postsBoundsChangedNotifications = true
            observation = NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification,
                                                                  object: clip, queue: .main) { [weak self, weak clip] _ in
                guard let clip else { return }
                self?.onScroll?(clip.bounds.minX)
            }
            DispatchQueue.main.async { [weak self, weak clip] in
                guard let clip else { return }
                self?.onScroll?(clip.bounds.minX)
            }
        }

        deinit {
            if let observation { NotificationCenter.default.removeObserver(observation) }
        }
    }
}
