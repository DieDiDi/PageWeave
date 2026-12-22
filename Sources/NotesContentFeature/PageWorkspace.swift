import AppKit
import Combine
import HTMLEditorKit
import WebKit

/// Owns the tab strip, preview slots and the single active source/Agent target.
/// A Markdown renderer is lent to a visible pane, not to every open tab.
@MainActor public final class PageWorkspace: ObservableObject {
    public static let shared = PageWorkspace()
    public struct Tab: Identifiable, Equatable {
        public let file: URL
        public let supportsPreview: Bool
        public var id: URL { file }
        public var html: Bool { HTMLDocument.supports(file) }
    }

    @Published public private(set) var document: Tab?
    @Published public private(set) var documents: [Tab] = []
    @Published public private(set) var previews = DocumentPreviewLayout()
    @Published public private(set) var editMode = false
    @Published public private(set) var editingSource = false
    @Published private var changing = false
    @Published private var loading: NotesContentController?
    private let primary: NotesContentController
    private var renderers: [NotesContentController] = []
    private var subscriptions: [ObjectIdentifier: Set<AnyCancellable>] = [:]
    private var pages: [URL: HTMLDocument] = [:]
    private var scrollPositions: [URL: Double] = [:]
    private var sourceModes: [URL: Bool] = [:]
    private var turns: [UUID: (token: String, file: URL)] = [:]
    private var backgroundEdits = Set<URL>()
    private var waiters = [CheckedContinuation<Void, Never>]()
    private let editorURL: URL?
    private let changed = PassthroughSubject<Void, Never>()
    public var pluginContextChanges: AnyPublisher<Void, Never> { changed.eraseToAnyPublisher() }
    public var showsDocument: Bool { document != nil }
    public var showsPreviews: Bool { document?.supportsPreview == true && (editMode || !editingSource) }
    public var reloading: Bool { renderers.contains(where: \.reloading) }
    public var switchingPreviewDocument: Bool { changing || renderers.contains(where: \.switchingPreviewDocument) }
    public var extensionManagerVisible: Bool { primary.extensionManagerVisible }
    public var dirty: Bool { active?.dirty == true }
    public var webView: WKWebView? { document.flatMap { webView(for: $0.file) } }
    public var loadingView: WKWebView? { loading?.webView }
    public var didFollowLocalFile: (@MainActor (URL) async -> Void)?
    public var materializeLinkedFile: (@MainActor (URL) async -> URL?)?

    private var active: HTMLDocument? { document.flatMap { pages[$0.file] } }
    private var notes: NotesContentController { renderer(for: document?.file) ?? primary }

    init(editorURL: URL? = Bundle.main.url(forResource: "editor", withExtension: "html", subdirectory: "HTMLEditor"),
         primary: NotesContentController? = nil) {
        self.editorURL = editorURL
        self.primary = primary ?? .shared
        observe(self.primary)
    }

    private func renderer(for file: URL?) -> NotesContentController? {
        guard let file else { return nil }
        return renderers.first { $0.document?.file == file }
    }

    public func webView(for file: URL) -> WKWebView? {
        pages[file]?.webView ?? renderer(for: file)?.webView
    }

    private func observe(_ controller: NotesContentController) {
        renderers.append(controller)
        var observers = Set<AnyCancellable>()
        controller.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }.store(in: &observers)
        controller.pluginContextChanges.sink { [weak self, weak controller] in
            guard let self, let controller, self.document?.file == controller.document?.file else { return }
            self.changed.send()
        }.store(in: &observers)
        subscriptions[ObjectIdentifier(controller)] = observers
        controller.didFollowLocalFile = { [weak self] url in await self?.didFollowLocalFile?(url) }
        controller.materializeLinkedFile = { [weak self] url in await self?.materializeLinkedFile?(url) }
        controller.openLinkedDocument = { [weak self, weak controller] file, position in
            guard let self, let controller else { throw CancellationError() }
            try await self.change {
                try await self.openTab(file, position: position, replacing: controller.document?.file)
            }
        }
        controller.rendererDidTerminate = { [weak self] in
            self?.objectWillChange.send()
            self?.changed.send()
        }
    }

    private func makePage(_ file: URL) async throws -> HTMLDocument {
        let page = try await HTMLDocument(file: file, editorURL: editorURL)
        page.onChange = { [weak self, weak page] in
            guard let self, self.active === page else { return }
            self.objectWillChange.send()
            self.changed.send()
        }
        return page
    }

    /// Serialize saves and pane changes. A reply arriving during a switch must
    /// wait for the save, then resolve its own original document.
    private func change<T>(_ work: () async throws -> T) async throws -> T {
        while changing { await withCheckedContinuation { waiters.append($0) } }
        try Task.checkCancellation()
        changing = true
        defer {
            loading = nil
            changing = false
            let pending = waiters
            waiters.removeAll()
            pending.forEach { $0.resume() }
            changed.send()
        }
        return try await work()
    }

    private func invalidateTarget() {
        active?.invalidateAll(keepingTurns: true)
        notes.invalidateEditorRequests()
    }

    private func reserved(_ file: URL) -> Bool {
        turns.values.contains { $0.file == file } || backgroundEdits.contains(file)
    }

    private func rememberScroll(_ controller: NotesContentController) async {
        guard let doc = controller.document, doc.isMarkdown, let view = controller.webView else { return }
        if let y = try? await view.evaluateJavaScript("window.ctx.view.getScrollTop()") as? Double {
            scrollPositions[doc.file] = y
        }
    }

    private func load(_ file: URL, keeping: Set<URL>, position: [String: Any]? = nil) async throws -> Tab {
        if HTMLDocument.supports(file) {
            if let page = pages[file], page.dirty || page.matchesDisk { return Tab(file: file, supportsPreview: true) }
            let page = try await makePage(file)
            pages[file]?.invalidateAll()
            pages[file] = page
            return Tab(file: file, supportsPreview: true)
        }
        let controller: NotesContentController
        if let existing = renderer(for: file) {
            controller = existing
        } else if let available = renderers.first(where: { candidate in
            guard let current = candidate.document else { return true }
            return !keeping.contains(current.file) && !reserved(current.file)
        }) {
            controller = available
        } else {
            controller = NotesContentController(serviceOwner: primary)
            observe(controller)
        }
        if controller.document?.file != file {
            await rememberScroll(controller)
            loading = controller
        }
        defer { loading = nil }
        try await controller.open(file, position: position)
        guard let opened = controller.document, opened.file == file else { throw CancellationError() }
        if position == nil, let y = scrollPositions.removeValue(forKey: file), y > 0, let view = controller.webView {
            _ = try? await view.callAsyncJavaScript("""
                const ctx = window.ctx;
                await ctx.lib.vue.nextTick();
                if (ctx.store.state.currentFile?.absolutePath === path) {
                    await ctx.action.getActionHandler('view.render-immediately')();
                    await ctx.view.scrollTopTo(y);
                }
                return true;
                """, arguments: ["y": y, "path": file.path], in: nil, contentWorld: .page)
        }
        return Tab(file: file, supportsPreview: opened.isMarkdown)
    }

    private func releaseSpareRenderers() async {
        let inUse = Set(previews.files + [document?.file].compactMap { $0 })
        for controller in renderers where controller !== primary {
            if let file = controller.document?.file, inUse.contains(file) || reserved(file) { continue }
            await rememberScroll(controller)
            subscriptions.removeValue(forKey: ObjectIdentifier(controller))
            renderers.removeAll { $0 === controller }
            controller.shutdown()
        }
    }

    private func layout(_ file: URL, source: Bool, split: Bool) async throws {
        if let page = pages[file] {
            if page.sourceMode != source || page.split != split {
                try await page.layout(source: source, split: split)
            }
        } else if let controller = renderer(for: file), controller.document?.isMarkdown == true {
            if controller.editMode && !split { try await controller.setEditMode(false) }
            if !controller.editMode && controller.editingSource != source { try await controller.showSource(source) }
            if !controller.editMode && split { try await controller.setEditMode(true) }
        }
    }

    private func apply(_ next: DocumentPreviewLayout, focus: Tab?, source: Bool = false, split: Bool) async throws {
        let previous = document
        let switching = focus?.file != previous?.file
        if switching { invalidateTarget() }
        let files = next.files
        var keeping = Set(files)
        if let focus { keeping.insert(focus.file) }
        do {
            for file in files where webView(for: file) == nil {
                let tab = try await load(file, keeping: keeping)
                guard tab.supportsPreview else { throw CancellationError() }
            }
            for file in files where file != focus?.file {
                try await layout(file, source: false, split: false)
            }
            if let focus { try await layout(focus.file, source: source, split: split) }
        } catch {
            if let previous { try? await layout(previous.file, source: editingSource, split: editMode) }
            await releaseSpareRenderers()
            throw error
        }
        previews = next
        document = focus
        if let focus { backgroundEdits.remove(focus.file) }
        editingSource = source
        editMode = split
        await releaseSpareRenderers()
    }

    public func open(_ file: URL, addingPreview: Bool = false, target: UUID? = nil) async throws {
        try await change { try await openTab(file, target: target, adding: addingPreview, preview: addingPreview) }
    }

    private func openTab(_ file: URL, position: [String: Any]? = nil, replacing: URL? = nil,
                         target: UUID? = nil, edge: DocumentPreviewLayout.Edge? = nil, adding: Bool = false,
                         preview: Bool = false) async throws {
        if document?.file == file, webView != nil, target == nil, !preview, position == nil { return }
        let outgoing = document?.file
        if outgoing != file {
            try await ensureCurrentFileSaved()
            invalidateTarget()
        }
        var next = previews
        next.place(file, replacing: replacing ?? outgoing, target: target, edge: edge, adding: adding)
        var keeping = Set(next.files)
        if !HTMLDocument.supports(file), !["md", "markdown", "mdx"].contains(file.pathExtension.lowercased()) {
            // An attachment opens outside the board. Leave every preview available for the return trip.
            keeping.formUnion(previews.files)
        }
        let tab: Tab
        do {
            tab = try await load(file, keeping: keeping, position: position)
        } catch {
            await releaseSpareRenderers()
            throw error
        }
        if !documents.contains(where: { $0.file == file }) { documents.append(tab) }
        if !tab.supportsPreview { next = previews }
        let split = editMode && tab.supportsPreview
        let source = !tab.supportsPreview || (!preview && !split && next.slots.count <= 1 && sourceModes[file] == true)
        try await apply(next, focus: tab, source: source, split: split)
    }

    public func arrange(_ choice: DocumentPreviewLayout.Preset) async throws {
        try await change {
            let candidates = documents.filter(\.supportsPreview)
            guard let focus = document?.supportsPreview == true ? document : candidates.first else { return }
            if focus.file != document?.file { try await ensureCurrentFileSaved() }
            var next = previews
            next.arrange(choice, active: focus.file, candidates: candidates.map(\.file))
            try await apply(next, focus: focus, split: editMode)
        }
    }

    public func showPreview(_ file: URL, in slot: UUID? = nil, edge: DocumentPreviewLayout.Edge? = nil) async throws {
        guard documents.contains(where: { $0.file == file && $0.supportsPreview }),
              slot == nil || previews.slots.contains(where: { $0.id == slot }) else { throw CancellationError() }
        try await change {
            try await openTab(file, target: slot, edge: edge, adding: true, preview: true)
        }
    }

    public func resize(_ divider: DocumentPreviewLayout.Divider, by delta: CGFloat) {
        guard !changing else { return }
        previews.resize(divider, by: delta)
    }

    public func reset(_ divider: DocumentPreviewLayout.Divider) {
        guard !changing else { return }
        previews.reset(divider)
    }

    /// Forward a hit only to the renderer which actually received it, before
    /// its native frame changes. The renderer checks its own source version.
    public func activatePreview(_ file: URL, point: CGPoint? = nil) async throws {
        guard previews.files.contains(file) else { throw CancellationError() }
        if let point, let view = webView(for: file) {
            _ = try await view.callAsyncJavaScript("""
                if (window.htmlEditor) window.htmlEditor.pickPreview(x, y);
                else window.__pmasterPluginSelection?.pick(x, y);
                return true;
                """, arguments: ["x": point.x, "y": point.y], in: nil, contentWorld: .page)
            guard webView(for: file) === view, previews.files.contains(file) else { throw CancellationError() }
        }
        if document?.file != file || webView == nil {
            try await change { try await openTab(file, preview: true) }
        } else { changed.send() }
    }

    public func closePreview(_ slot: UUID) async throws {
        try await change {
            guard let removed = previews.slots.first(where: { $0.id == slot }) else { return }
            var next = previews
            next.remove(slot)
            if !documents.isEmpty { next.keepDropTarget() }
            var focus = document
            if let file = removed.file, document?.file == file {
                try await ensureCurrentFileSaved()
                focus = next.files.first.flatMap { url in documents.first { $0.file == url } }
            }
            try await apply(next, focus: focus, split: editMode)
        }
    }

    public func close(_ file: URL) async throws {
        try await change {
            guard let index = documents.firstIndex(where: { $0.file == file }) else { return }
            let current = document?.file == file
            if current { try await ensureCurrentFileSaved() }
            else { try await pages[file]?.save() }
            var next = previews
            if let id = next.slots.first(where: { $0.file == file })?.id { next.remove(id) }
            let remaining = documents.filter { $0.file != file }
            var focus = document
            if current {
                invalidateTarget()
                focus = next.files.first.flatMap { url in remaining.first { $0.file == url } }
                if focus == nil, !remaining.isEmpty {
                    let target = remaining[min(index, remaining.count - 1)]
                    focus = try await load(target.file, keeping: Set(next.files))
                    if target.supportsPreview { next.place(target.file, replacing: nil) }
                }
            }
            backgroundEdits.remove(file)
            if !reserved(file) {
                try await discard(file)
            }
            documents = remaining
            if remaining.isEmpty { next = DocumentPreviewLayout() }
            scrollPositions[file] = nil
            sourceModes[file] = nil
            try await apply(next, focus: focus, source: current ? focus?.supportsPreview == false : editingSource,
                            split: editMode && focus?.supportsPreview == true)
        }
    }

    public func reloadHTML() async throws {
        try await change {
            guard let old = active else { return }
            let page = try await makePage(old.file)
            try await page.layout(source: editingSource, split: editMode)
            guard active === old else { throw CancellationError() }
            old.invalidateAll()
            pages[old.file] = page
        }
    }

    public func showSource(_ source: Bool) async throws {
        guard let document, document.supportsPreview, !editMode else { return }
        try await change {
            try await layout(document.file, source: source, split: false)
            sourceModes[document.file] = source
            editingSource = source
        }
    }

    public func setEditMode(_ enabled: Bool) async throws {
        guard let document, document.supportsPreview else { return }
        try await change {
            let source = !enabled && previews.slots.count == 1 && sourceModes[document.file] == true
            try await layout(document.file, source: source, split: enabled)
            editingSource = source
            editMode = enabled
        }
    }

    public func ensureCurrentFileSaved() async throws {
        if let active { try await active.save() }
        else if let controller = renderer(for: document?.file) { try await controller.ensureCurrentFileSaved() }
    }

    public func prepareToQuit(revealWorkspace: () -> Void) async -> Bool {
        do { for page in pages.values { try await page.save() } }
        catch { revealWorkspace(); NSAlert(error: error).runModal(); return false }
        for controller in renderers {
            if !(await controller.prepareToQuit(revealWorkspace: revealWorkspace)) { return false }
        }
        return true
    }

    public func shutdown() {
        for controller in renderers.reversed() { controller.shutdown() }
        pages.removeAll()
        renderers = [primary]
        subscriptions = subscriptions.filter { $0.key == ObjectIdentifier(primary) }
        document = nil
        documents = []
        previews = DocumentPreviewLayout()
        editMode = false
        editingSource = false
        sourceModes.removeAll()
        scrollPositions.removeAll()
        turns.removeAll()
        backgroundEdits.removeAll()
    }

    public func openExtensions() async throws { try await primary.openExtensions() }
    public func openSettings() async throws { try await primary.openSettings() }
    public func reloadEditor() async throws {
        try await change {
            for renderer in renderers where renderer.document != nil { try await renderer.reloadEditor() }
        }
    }

    private func discard(_ file: URL) async throws {
        pages.removeValue(forKey: file)?.invalidateAll()
        for controller in renderers where controller.documents.contains(where: { $0.file == file }) {
            try await controller.close(file, selectNext: false)
        }
    }

    public func invalidateScriptSelection(owner: UUID) {
        for renderer in renderers { renderer.invalidateScriptSelection(owner: owner) }
        for page in pages.values { page.invalidate(owner) }
        guard let turn = turns.removeValue(forKey: owner) else { return }
        Task { [weak self] in await self?.retire(turn.file) }
    }

    private func retire(_ file: URL) async {
        guard !reserved(file), document?.file != file, !previews.files.contains(file) else { return }
        try? await change {
            guard !reserved(file), document?.file != file, !previews.files.contains(file) else { return }
            if !documents.contains(where: { $0.file == file }) { try await discard(file) }
            await releaseSpareRenderers()
        }
    }

    public func captureScriptSelection(scope: NotesContentController.PluginEditScope, owner: UUID,
                                       keepForTurn: Bool = false) async throws -> NotesContentController.PluginEditTarget {
        guard let file = document?.file else { throw CancellationError() }
        return try await change {
            guard document?.file == file else { throw CancellationError() }
            return try await capture(file, scope: scope, owner: owner, pinned: keepForTurn && scope != .script)
        }
    }

    private func capture(_ file: URL, scope: NotesContentController.PluginEditScope, owner: UUID,
                         pinned: Bool) async throws -> NotesContentController.PluginEditTarget {
        invalidateScriptSelection(owner: owner)
        let target: NotesContentController.PluginEditTarget
        if let page = pages[file] {
            let result = try await page.capture(scope: scope.rawValue, owner: owner, pinned: pinned)
            guard pages[file] === page, let text = result["text"] as? String,
                  let revision = result["revision"] as? String, let token = result["token"] as? String else {
                page.invalidate(owner)
                throw CancellationError()
            }
            target = .init(text: text, token: token, file: file, revision: revision, position: result["position"] as? [String: Any])
        } else if let controller = renderer(for: file) {
            target = try await controller.captureScriptSelection(scope: scope, owner: owner, pinned: pinned)
        } else {
            throw CancellationError()
        }
        if pinned { turns[owner] = (target.token, file) }
        return target
    }

    public func replaceScriptSelection(token: String, text: String, owner: UUID) async throws {
        if let turn = turns[owner] {
            guard turn.token == token else { throw CancellationError() }
            try await change {
                guard turns[owner]?.token == token else { throw CancellationError() }
                defer { invalidateScriptSelection(owner: owner) }
                try await replaceTurn(file: turn.file, owner: owner, token: token, text: text)
            }
            return
        }
        guard !changing, let file = document?.file else { throw CancellationError() }
        if let active { try await active.replace(owner: owner, token: token, text: text) }
        else if let controller = renderer(for: file) { try await controller.replaceScriptSelection(token: token, text: text, owner: owner) }
        else { throw CancellationError() }
    }

    private func replaceTurn(file: URL, owner: UUID, token: String, text: String,
                             edit: (old: String, new: String)? = nil) async throws {
        let background = file != document?.file
        guard try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]).isRegularFile == true,
              file.resolvingSymlinksInPath().standardizedFileURL.path == file.standardizedFileURL.path else {
            throw NSError(domain: "PageWeave", code: 1, userInfo: [NSLocalizedDescriptionKey: "原文件已移动或路径发生变化。"])
        }
        if let page = pages[file] {
            try await page.replace(owner: owner, token: token, text: text, edit: edit)
        } else if let controller = renderer(for: file) {
            if background && controller.isEncrypted {
                throw NSError(domain: "PageWeave", code: 2, userInfo: [NSLocalizedDescriptionKey: "加密笔记需要在前台输入保存密码，请回到原文档。"])
            }
            try await controller.replaceScriptSelection(token: token, text: text, owner: owner, edit: edit)
        } else { throw CancellationError() }
        guard background else { return }
        backgroundEdits.insert(file)
        do {
            if let page = pages[file] { try await page.save() }
            else { try await renderer(for: file)?.saveBackgroundEdit(file: file) }
            if !documents.contains(where: { $0.file == file }) { backgroundEdits.remove(file) }
        } catch {
            // Keep a recoverable buffer and show its tab if disk access changed.
            if !documents.contains(where: { $0.file == file }) { documents.append(Tab(file: file, supportsPreview: true)) }
            throw error
        }
    }

    /// A versioned workspace operation may address a visible background pane.
    /// Keep it mounted and update the same buffer the reader sees.
    public func workspaceSnapshot(for file: URL) async throws -> DocumentSnapshot? {
        if document?.file == file { return try await activeDocumentSnapshot() }
        guard previews.files.contains(file) || reserved(file) || renderer(for: file) != nil else { return nil }
        if let page = pages[file] {
            guard page.dirty || page.matchesDisk, let result = try await page.snapshot(), pages[file] === page else { return nil }
            return DocumentSnapshot(file: file, result: result)
        }
        guard let controller = renderer(for: file), !controller.isEncrypted else { return nil }
        return try await controller.activeDocumentSnapshot()
    }

    public func replaceWorkspaceDocument(_ snapshot: DocumentSnapshot, text: String,
                                         edit: (old: String, new: String)?,
                                         validate: () throws -> Void) async throws {
        try await change {
            let owner = UUID(), file = snapshot.file
            defer { invalidateScriptSelection(owner: owner) }
            let target = try await capture(file, scope: .document, owner: owner, pinned: true)
            guard target.revision == snapshot.documentRevision, target.text.utf8.elementsEqual(snapshot.text.utf8) else {
                throw NSError(domain: "PageWeave", code: 3, userInfo: [NSLocalizedDescriptionKey: "文档内容已变化，请重新读取。"])
            }
            try validate()
            try await replaceTurn(file: file, owner: owner, token: target.token, text: text, edit: edit)
            if file == document?.file { try await ensureCurrentFileSaved() }
        }
    }

    public func activeDocumentSnapshot() async throws -> DocumentSnapshot? {
        while changing { await withCheckedContinuation { waiters.append($0) } }
        try Task.checkCancellation()
        guard let file = document?.file else { return nil }
        guard let active else {
            guard let controller = renderer(for: file) else { return nil }
            let snapshot = try await controller.activeDocumentSnapshot()
            return document?.file == file && renderer(for: file) === controller ? snapshot : nil
        }
        guard let result = try await active.snapshot(), self.active === active else { return nil }
        return DocumentSnapshot(file: active.file, result: result)
    }
}

extension PageWorkspace {
    /// Full, LF-normalized source for local analysis. The normal sidebar snapshot stays bounded.
    public func agentSource(for file: URL) async throws -> String {
        guard document?.file == file, document?.supportsPreview == true else { throw CancellationError() }
        let value: String
        if let page = active {
            value = try await page.source()
            guard active === page else { throw CancellationError() }
        } else {
            value = try await notes.markdownSource(for:file)
        }
        guard document?.file == file else { throw CancellationError() }
        return value
    }

    public func locateSource(for file: URL, expected: String, range: Range<Int>, select: Bool) async throws -> Bool {
        guard document?.file == file, document?.supportsPreview == true else { throw CancellationError() }
        if !editMode && !editingSource { try await setEditMode(true) }
        guard document?.file == file else { throw CancellationError() }
        if let page = active {
            let result = try await page.locate(expected:expected,range:range,select:select)
            return result && active === page
        }
        let result = try await notes.locateMarkdown(file:file,expected:expected,range:range,select:select)
        return result && document?.file == file
    }
}
