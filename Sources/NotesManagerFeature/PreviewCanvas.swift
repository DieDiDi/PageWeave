import AppKit
import NotesContentFeature
import SwiftUI
import WebKit

/// The same rectangles drive the AppKit hit test, the WebKit content and the SwiftUI chrome.
struct PreviewFrames {
    static let gap: CGFloat = 10
    static let heading: CGFloat = 34
    let bounds: CGRect
    let board: DocumentPreviewLayout.Geometry
    let source: CGRect?

    init(size: CGSize, layout: DocumentPreviewLayout, split: Bool, sourceWidth: CGFloat?) {
        bounds = CGRect(origin: .zero, size: size)
        let width = size.width
        let requested = sourceWidth ?? min(485, max(280, (width * 0.32).rounded()))
        let minimum = min(210, width * 0.35)
        let code = split ? min(max(minimum, requested), width - min(248, width * 0.48)).rounded() : 0
        source = split ? CGRect(x: width - code, y: 0, width: code, height: size.height) : nil
        let left = CGRect(x: Self.gap, y: Self.gap, width: max(0, width - code - 2 * Self.gap),
                          height: max(0, size.height - 2 * Self.gap))
        board = layout.geometry(in: left, gap: Self.gap)
    }

    static func body(_ cell: DocumentPreviewLayout.Cell) -> CGRect {
        let rect = cell.frame
        return CGRect(x: rect.minX + 1, y: rect.minY + heading + 1,
                      width: max(0, rect.width - 2), height: max(0, rect.height - heading - 2))
    }

    var sourceBody: CGRect? {
        source.map { CGRect(x: $0.minX + 1, y: Self.heading, width: max(0, $0.width - 1), height: max(0, $0.height - Self.heading)) }
    }
}

struct PreviewCanvas: NSViewRepresentable {
    let workspace: PageWorkspace
    let frames: PreviewFrames
    let drag: PreviewDrag
    let visible: Bool
    let activate: (URL, CGPoint) -> Void
    let drop: (URL, UUID, DocumentPreviewLayout.Edge?) -> Void

    func makeNSView(context: Context) -> PreviewCanvasView { PreviewCanvasView() }

    func updateNSView(_ view: PreviewCanvasView, context: Context) {
        drag.canvas = view
        view.activate = activate
        view.drop = drop
        view.show(workspace, frames: frames, visible: visible)
    }

    static func dismantleNSView(_ view: PreviewCanvasView, coordinator: ()) { view.detach() }
}

/// The active renderer draws both its preview and the single source column.
/// Other renderers occupy only their preview. Their web views stay attached
/// while switching panes so selection, undo and scrolling survive activation.
@MainActor final class PreviewCanvasView: NSView {
    override var isFlipped: Bool { true }
    var activate: ((URL, CGPoint) -> Void)?
    var drop: ((URL, UUID, DocumentPreviewLayout.Edge?) -> Void)?
    private(set) var cells = [DocumentPreviewLayout.Cell]()
    private(set) var dragLocation: CGPoint?
    private var monitor: Any?
    private var pressed: URL?
    private var placements: [ObjectIdentifier: Placement] = [:]

    private struct Placement: Equatable {
        var frame: CGRect
        var preview: CGRect?
        var source: CGRect?
        var multiple = false
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
        guard window != nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseDragged, .leftMouseUp]) { [weak self] event in
            self?.observeClick(event)
            return event
        }
    }

    func detach() {
        if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
        for view in subviews { view.removeFromSuperview() }
        placements.removeAll()
        activate = nil
        drop = nil
    }

    private func observeClick(_ event: NSEvent) {
        guard !isHiddenOrHasHiddenAncestor, let window, event.window === window else { return }
        let point = convert(event.locationInWindow, from: nil)
        if event.type == .leftMouseDragged { dragLocation = point; return }
        let hit = cells.first { PreviewFrames.body($0).contains(point) }
        if event.type == .leftMouseDown { dragLocation = nil; pressed = hit?.slot.file; return }
        defer { pressed = nil }
        guard let hit, let file = pressed, file == hit.slot.file else { return }
        let body = PreviewFrames.body(hit)
        // Let the WebKit selection settle before changing the pane's frame.
        let position = CGPoint(x: point.x - body.minX, y: point.y - body.minY)
        DispatchQueue.main.async { [weak self] in self?.activate?(file, position) }
    }

    func show(_ workspace: PageWorkspace, frames: PreviewFrames, visible: Bool) {
        if !visible, let window, let responder = window.firstResponder as? NSView, responder.isDescendant(of: self) {
            window.makeFirstResponder(nil)
        }
        isHidden = !visible
        cells = workspace.showsPreviews || workspace.document == nil ? frames.board.cells : []
        var targets: [(WKWebView, Placement)] = []
        if workspace.showsPreviews {
            for cell in cells {
                guard let file = cell.slot.file, let view = workspace.webView(for: file) else { continue }
                let active = workspace.document?.file == file
                let source = active ? frames.sourceBody : nil
                let body = PreviewFrames.body(cell)
                let placement = Placement(frame: source == nil ? body : frames.bounds, preview: body, source: source,
                                          multiple: cells.count > 1)
                if source != nil { targets.insert((view, placement), at: 0) }
                else { targets.append((view, placement)) }
            }
        } else if let view = workspace.webView {
            targets.append((view, Placement(frame: frames.bounds)))
        }
        if let loading = workspace.loadingView, !targets.contains(where: { $0.0 === loading }) {
            targets.append((loading, Placement(frame: frames.bounds)))
        }
        let views = targets.map { $0.0 }
        if subviews != views {
            for old in subviews where !views.contains(where: { $0 === old }) {
                placements[ObjectIdentifier(old)] = nil
                old.removeFromSuperview()
            }
            subviews = views
        }
        for (view, placement) in targets {
            let id = ObjectIdentifier(view)
            guard placements[id] != placement else { continue }
            placements[id] = placement
            view.frame = placement.frame
            view.isHidden = false
            let preview = placement.preview ?? .zero
            let source = placement.source ?? .zero
            view.callAsyncJavaScript(Self.positionScript, arguments: [
                "board": placement.preview != nil, "split": placement.source != nil, "multiple": placement.multiple,
                "p": [preview.minX, preview.minY, preview.width, preview.height],
                "s": [source.minX, source.minY, source.width, source.height]
            ], in: nil, in: .page, completionHandler: nil)
        }
    }

    // The shell is trusted. Never inject into an HTML document's sandboxed iframe.
    private static let positionScript = #"""
    const root = document.documentElement;
    if (!document.getElementById('pw-board-position')) {
        const style = document.createElement('style');
        style.id = 'pw-board-position';
        style.textContent = `
        [data-pw-multi] .floating-editor-hint,
        [data-pw-split] .floating-editor-hint,
        [data-pw-board] body > #preview > header,
        [data-pw-split] .layout.newapp3-edit-mode .newapp3-preview-heading,
        [data-pw-split] .layout.newapp3-edit-mode .newapp3-source-heading,
        [data-pw-split] .layout.newapp3-edit-mode .content > .editor > .sash-left,
        [data-pw-split] .layout.newapp3-edit-mode .content-right-side,
        [data-pw-split] body.split > #source > header,
        [data-pw-split] body.split > #divider { display: none !important }
        [data-pw-board] .layout .markdown-view { padding: 14px !important }
        [data-pw-split] .layout.newapp3-edit-mode .newapp3-preview-frame { padding: 0 !important }
        [data-pw-split] .layout.newapp3-edit-mode .newapp3-preview-card { border: 0 !important; border-radius: 0 !important }
        [data-pw-split] .layout.newapp3-edit-mode .content,
        [data-pw-split] body.split { position: relative; background: #fafafa !important }
        @media (prefers-color-scheme: dark) {
            [data-pw-split] .layout.newapp3-edit-mode .content, [data-pw-split] body.split { background: #242426 !important }
        }
        [data-pw-split] .layout.newapp3-edit-mode .content > .preview,
        [data-pw-split] body.split > #preview {
            position: absolute !important; border: 0 !important; overflow: hidden;
            left: var(--pw-x) !important; top: var(--pw-y) !important;
            width: var(--pw-w) !important; height: var(--pw-h) !important;
            border-radius: 0 0 6px 6px;
        }
        [data-pw-split] .layout.newapp3-edit-mode .content > .editor,
        [data-pw-split] body.split > #source {
            position: absolute !important; border: 0 !important; overflow: hidden;
            left: var(--pw-sx) !important; top: var(--pw-sy) !important;
            width: var(--pw-sw) !important; height: var(--pw-sh) !important;
        }
        `;
        document.head.appendChild(style);
    }
    const activated = split && !root.hasAttribute('data-pw-split');
    if (multiple && document.querySelector('.floating-editor-active')) {
        window.ctx?.action.getActionHandler('layout.hide-floating-editor')();
    }
    root.toggleAttribute('data-pw-board', board);
    root.toggleAttribute('data-pw-multi', multiple);
    root.toggleAttribute('data-pw-split', split);
    if (split) {
        for (const [i,k] of ['x','y','w','h'].entries()) {
            root.style.setProperty('--pw-'+k, p[i]+'px');
            root.style.setProperty('--pw-s'+k, s[i]+'px');
        }
    }
    window.ctx?.layout.emitResize();
    window.__pwRestorePreview?.();
    window.htmlEditor?.boardLayout(activated);
    if (split && window.ctx) {
        await window.ctx.lib.vue.nextTick();
        const editor = window.ctx.editor.getEditor();
        editor?.layout();
        if (activated) {
            window.__pmasterPluginSelection?.reveal();
            editor?.render(true);
        }
    }
    """#
}
