import AppKit
import SwiftUI
import CategoryUI
import MdAICore

private enum NoteRow: Hashable {
    case root, category(UUID), file(UUID)

    var categoryID: UUID? {
        if case let .category(id) = self { return id }
        return nil
    }
}
private final class NoteNode: NSObject {
    let key: NoteRow
    let library: NotesLibrary
    init(_ key: NoteRow, library: NotesLibrary) { self.key = key; self.library = library }
}

final class NoteTreeView: NSOutlineView {
    var rowMenu: ((Int) -> NSMenu?)?
    var activateRow: ((Int) -> Void)?
    var dragWriter: (() -> NSPasteboardWriting?)?
    var removeSelection: (() -> Void)?

    private struct Press {
        let node: NoteNode?
        let point: NSPoint
        let modifiers: NSEvent.ModifierFlags
        let selection: IndexSet
        let onItem: Bool
        let opensItem: Bool
    }

    private var press: Press?
    private var lastClickedItem: NoteNode?
    private var trackingRow = false
    private var selectionAnchor: NoteNode?
    private var marquee: NotesMarqueeSelection?
    private var marqueePointer: NSPoint?
    private var scrollTimer: Timer?

    override func mouseDown(with event: NSEvent) {
        cancelPointerTracking()
        let previousItem = lastClickedItem
        lastClickedItem = nil
        let point = convert(event.locationInWindow, from: nil)
        let row = row(at: point)
        if event.modifierFlags.contains(.control) || (row >= 0 && frameOfOutlineCell(atRow: row).contains(point)) {
            super.mouseDown(with: event)
            return
        }

        trackingRow = true
        window?.makeFirstResponder(self)
        let node = row >= 0 ? item(atRow: row) as? NoteNode : nil
        let cell = row >= 0 ? view(atColumn: 0, row: row, makeIfNecessary: true) as? NoteCell : nil
        let onItem = cell?.containsItem(at: point, in: self) ?? false
        let modifiers = event.modifierFlags.intersection([.shift, .command])
        press = Press(node: node, point: point, modifiers: modifiers, selection: selectedRowIndexes,
                      onItem: onItem, opensItem: event.clickCount == 2 && node != nil && previousItem === node)
        if onItem, modifiers.isEmpty, !selectedRowIndexes.contains(row) {
            selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard trackingRow else { super.mouseDragged(with: event); return }
        let point = convert(event.locationInWindow, from: nil)
        if marquee != nil {
            updateMarquee(at: event.locationInWindow)
            return
        }
        guard let press, hypot(point.x - press.point.x, point.y - press.point.y) >= 4 else { return }
        if press.onItem {
            self.press = nil
            guard press.modifiers.isEmpty, let node = press.node else { return }
            beginItemDrag(node, event: event)
        } else {
            lastClickedItem = nil
            marquee = NotesMarqueeSelection(anchor: press.point, initialSelection: press.selection,
                                            modifiers: press.modifiers)
            updateMarquee(at: event.locationInWindow)
        }
    }

    override func mouseUp(with event: NSEvent) {
        guard trackingRow else { super.mouseUp(with: event); return }
        if marquee != nil {
            updateMarquee(at: event.locationInWindow)
            selectionAnchor = selectedRow >= 0 ? item(atRow: selectedRow) as? NoteNode : nil
            cancelPointerTracking()
            return
        }

        let click = press
        cancelPointerTracking()
        let point = convert(event.locationInWindow, from: nil)
        guard let click, hypot(point.x - click.point.x, point.y - click.point.y) < 4 else { return }
        guard let node = click.node else {
            if click.modifiers.isEmpty {
                selectionAnchor = nil
                deselectAll(self)
            }
            return
        }
        let row = row(at: point)
        guard row >= 0, (item(atRow: row) as? NoteNode) === node else { return }
        finishClick(row, node: node, press: click)
    }

    private func finishClick(_ row: Int, node: NoteNode, press: Press) {
        if press.modifiers.contains(.shift) {
            let anchorRow = selectionAnchor.map { self.row(forItem: $0) } ?? -1
            let start = anchorRow >= 0 ? anchorRow : (selectedRow >= 0 ? selectedRow : row)
            selectionAnchor = item(atRow: start) as? NoteNode
            let range = min(start, row)..<(max(start, row) + 1)
            selectRowIndexes(IndexSet(integersIn: range), byExtendingSelection: press.modifiers.contains(.command))
            return
        }
        selectionAnchor = node
        if press.modifiers.contains(.command) {
            var selection = selectedRowIndexes
            if selection.contains(row) { selection.remove(row) }
            else { selection.insert(row) }
            selectRowIndexes(selection, byExtendingSelection: false)
            return
        }
        selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
        lastClickedItem = node
        if node.key == .root ? !press.opensItem : press.opensItem { activateRow?(row) }
    }

    private func beginItemDrag(_ node: NoteNode, event: NSEvent) {
        let row = row(forItem: node)
        guard row >= 0, selectedRowIndexes.contains(row), let writer = dragWriter?() else { return }
        let frame = rect(ofRow: row).intersection(visibleRect)
        guard !frame.isEmpty, let snapshot = bitmapImageRepForCachingDisplay(in: frame) else { return }
        cacheDisplay(in: frame, to: snapshot)
        let image = NSImage(size: frame.size)
        image.addRepresentation(snapshot)
        let draggingItem = NSDraggingItem(pasteboardWriter: writer)
        draggingItem.setDraggingFrame(frame, contents: dragImage(image, count: numberOfSelectedRows))
        beginDraggingSession(with: [draggingItem], event: event, source: self)
    }

    private func dragImage(_ image: NSImage, count: Int) -> NSImage {
        guard count > 1 else { return image }
        return NSImage(size: image.size, flipped: false) { bounds in
            image.draw(in: bounds)
            let label = NSAttributedString(string: String(count), attributes: [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold),
                .foregroundColor: NSColor.white
            ])
            let size = label.size()
            let badge = NSRect(x: bounds.maxX - size.width - 18, y: bounds.midY - 8,
                               width: size.width + 12, height: 16)
            NSColor.controlAccentColor.setFill()
            NSBezierPath(roundedRect: badge, xRadius: 8, yRadius: 8).fill()
            label.draw(at: NSPoint(x: badge.midX - size.width / 2, y: badge.midY - size.height / 2))
            return true
        }
    }

    private func updateMarquee(at pointer: NSPoint) {
        guard let marquee else { return }
        marqueePointer = pointer
        let point = convert(pointer, from: nil)
        let selection = marquee.update(to: point, in: self)
        if selection != selectedRowIndexes { selectRowIndexes(selection, byExtendingSelection: false) }
        if marquee.autoscrollDelta(at: point, in: self) == 0 {
            scrollTimer?.invalidate()
            scrollTimer = nil
        } else if scrollTimer == nil {
            let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.scrollMarquee() }
            }
            scrollTimer = timer
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    private func scrollMarquee() {
        guard let marquee, let pointer = marqueePointer, let scroll = enclosingScrollView else { return }
        let clip = scroll.contentView
        let delta = marquee.autoscrollDelta(at: convert(pointer, from: nil), in: self)
        let bounds = clip.bounds.offsetBy(dx: 0, dy: delta)
        let origin = clip.constrainBoundsRect(bounds).origin
        guard origin != clip.bounds.origin else { return }
        clip.scroll(to: origin)
        scroll.reflectScrolledClipView(clip)
        updateMarquee(at: pointer)
    }

    func cancelPointerTracking() {
        marquee?.finish()
        marquee = nil
        marqueePointer = nil
        scrollTimer?.invalidate()
        scrollTimer = nil
        press = nil
        trackingRow = false
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if newWindow == nil { cancelPointerTracking() }
        super.viewWillMove(toWindow: newWindow)
    }

    override func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext) -> NSDragOperation {
        context == .withinApplication ? .move : []
    }

    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 53 where marquee != nil:
            let selection = press?.selection ?? []
            cancelPointerTracking()
            selectRowIndexes(selection, byExtendingSelection: false)
        case 36, 76:
            if numberOfSelectedRows == 1 { activateRow?(selectedRow) }
        case 51, 117:
            if numberOfSelectedRows > 0 { removeSelection?() }
        default:
            super.keyDown(with: event)
            if numberOfSelectedRows == 1 { selectionAnchor = item(atRow: selectedRow) as? NoteNode }
        }
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        let row = row(at: convert(event.locationInWindow, from: nil))
        if row >= 0, !selectedRowIndexes.contains(row) {
            selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
            selectionAnchor = item(atRow: row) as? NoteNode
        }
        return rowMenu?(row)
    }
}

struct NotesOutline: NSViewRepresentable {
    var sidebar: NotesFileSidebar
    let categorySameLevelOnly: Bool
    let revision: Int
    @Environment(\.colorScheme) var scheme
    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeNSView(context: Context) -> NSScrollView {
        let outline = NoteTreeView()
        let column = NSTableColumn(identifier: .init("notes"))
        outline.addTableColumn(column)
        outline.outlineTableColumn = column
        outline.headerView = nil
        outline.verticalMotionCanBeginDrag = true
        outline.style = .inset
        outline.usesAlternatingRowBackgroundColors = true
        outline.rowSizeStyle = .custom
        outline.rowHeight = 25
        outline.intercellSpacing = NSSize(width: 0, height: 1)
        outline.columnAutoresizingStyle = .lastColumnOnlyAutoresizingStyle
        outline.allowsEmptySelection = true
        outline.allowsMultipleSelection = true
        outline.indentationPerLevel = 15
        outline.setAccessibilityLabel("分类与文件")
        let c = context.coordinator
        outline.delegate = c
        outline.dataSource = c
        outline.activateRow = { [weak c, weak outline] row in
            guard let outline else { return }
            c?.activate(row, in: outline)
        }
        outline.dragWriter = { [weak c, weak outline] in
            guard let outline else { return nil }
            return c?.dragWriter(in: outline)
        }
        outline.rowMenu = { [weak c, weak outline] row in
            guard let outline else { return nil }
            return c?.menu(row, in: outline)
        }
        outline.removeSelection = { [weak c, weak outline] in
            guard let outline else { return }
            c?.removeSelection(in: outline)
        }
        outline.registerForDraggedTypes([Coordinator.selectionType, .fileURL])
        outline.setDraggingSourceOperationMask(.move, forLocal: true)
        outline.setDraggingSourceOperationMask([], forLocal: false)
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.documentView = outline
        outline.autoresizingMask = [.width]
        return scroll
    }
    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let tree = scroll.documentView as? NoteTreeView else { return }
        context.coordinator.update(self, tree)
    }

    @MainActor final class Coordinator: NSObject, NSOutlineViewDataSource, NSOutlineViewDelegate {
        static let selectionType = NSPasteboard.PasteboardType("com.vibecoding.projectmanage.PageWeave.notes-selection")

        private struct DragSelection: Codable {
            let files: Set<UUID>
            let categories: [UUID]
            let workspace: URL?
            var selection: NotesSelection { NotesSelection(files: files, categories: Set(categories)) }
        }

        private struct ValidatedDrop {
            let sequence: Int
            let destination: NotesDropDestination
            let items: DragSelection?
            let workspace: URL?
        }
        private static let genericFileIcon = NSWorkspace.shared.icon(for: .item).tiffRepresentation
        private var host: NotesOutline
        private var group: WorkspaceGroup? { host.sidebar.group }
        private var lib: NotesLibrary { group?.active ?? host.sidebar.library }
        private var sidebar: NotesFileSidebar {
            var current = host.sidebar
            if current.library !== lib { current.library = lib }
            return current
        }
        private var categories: [UUID?: [UUID]] { lib.sidebarCategoryChildren }
        private var libraries: [NotesLibrary] = []
        private var grouped = false
        private var nodes: [String: [NoteRow: NoteNode]] = [:]
        private var expanded: [String: Set<UUID>] = [:]
        private var collapsed = Set<String>()
        private var revisions: [String: Int] = [:]
        private var activeFile: URL?
        private var lastFeedback: UUID?
        private var lastDisclosure: UUID?
        private var selectedCategory: UUID?
        private var restoringExpansion = false
        private var updatingTree = false
        private var validatedDrop: ValidatedDrop?

        init(_ host: NotesOutline) { self.host = host }

        private func node(_ key: NoteRow, in owner: NotesLibrary? = nil) -> NoteNode {
            let library = owner ?? lib
            if let existing = nodes[library.workspaceID]?[key] { return existing }
            let value = NoteNode(key, library: library)
            nodes[library.workspaceID, default: [:]][key] = value
            return value
        }

        private func focus(_ owner: NotesLibrary) {
            if owner !== lib {
                group?.focus(owner)
                sidebar.selectedCategory = nil
            }
        }

        func update(_ new: NotesOutline, _ tree: NSOutlineView) {
            let changedAppearance = new.scheme != host.scheme
            host = new
            let next = group?.visible ?? [lib]
            let current = Dictionary(uniqueKeysWithValues: next.map { ($0.workspaceID, $0.revision) })
            let changed = current != revisions || grouped != (group?.members.isEmpty == false)
            let disclosureChanged = sidebar.disclosure.map { $0.id != lastDisclosure } ?? false
            updatingTree = true
            defer {
                updatingTree = false
                if changed || changedAppearance || disclosureChanged {
                    Task { [weak self, weak tree] in
                        guard let self, let tree else { return }
                        if tree.numberOfSelectedRows > 0 { updateSelectedCategory(in: tree) }
                        publishSelection(in: tree)
                    }
                }
            }
            if changed || changedAppearance {
                (tree as? NoteTreeView)?.cancelPointerTracking()
                let selection = selectedNodes(in: tree)
                libraries = next
                grouped = group?.members.isEmpty == false
                nodes = nodes.filter { current[$0.key] != nil }
                expanded = expanded.filter { current[$0.key] != nil }
                for owner in libraries {
                    let key = owner.workspaceID
                    if expanded[key] == nil { expanded[key] = owner.loadExpandedCategories() }
                    nodes[key] = nodes[key]?.filter { row, _ in
                        switch row {
                        case .root: return true
                        case .file(let id): return owner.filesByID[id] != nil
                        case .category(let id): return owner.categoriesByID[id] != nil
                        }
                    }
                }
                restoringExpansion = true
                tree.reloadData()
                for owner in libraries {
                    if grouped {
                        guard !collapsed.contains(owner.workspaceID) else { continue }
                        tree.expandItem(node(.root, in: owner))
                    }
                    restoreExpandedChildren(of: nil, owner: owner, in: tree)
                }
                restoringExpansion = false
                let rows = selection.map { tree.row(forItem: $0) }.filter { $0 >= 0 }
                tree.selectRowIndexes(IndexSet(rows), byExtendingSelection: false)
                revisions = current
            }
            if let request = sidebar.disclosure, request.id != lastDisclosure,
               let owner = libraries.first(where: { $0.workspaceID == request.owner }) {
                lastDisclosure = request.id
                let row = node(request.category.map(NoteRow.category) ?? .root, in: owner)
                if request.expand {
                    if let category = request.category { reveal(category, owner: owner, in: tree) }
                    tree.expandItem(row, expandChildren: request.recursive)
                    let index = tree.row(forItem: row)
                    if index >= 0 { tree.scrollRowToVisible(index) }
                } else {
                    tree.collapseItem(row, collapseChildren: request.recursive)
                }
            }
            if let feedback = sidebar.importFeedback, feedback.id != lastFeedback {
                lastFeedback = feedback.id
                let keepOpen = Set(feedback.result.rootCategoryIDs)
                for id in feedback.result.createdCategoryIDs.subtracting(keepOpen) {
                    tree.collapseItem(node(.category(id)))
                }
                if let target = feedback.target { reveal(target, in: tree) }
                for id in keepOpen { reveal(id, in: tree) }
            }
            if sidebar.selectedCategory != selectedCategory {
                selectedCategory = sidebar.selectedCategory
                if let id = selectedCategory, let parent = lib.categoriesByID[id]?.parentID { reveal(parent, in: tree) }
            }
            if let url = sidebar.activeFile, activeFile != url, tree.numberOfSelectedRows <= 1 {
                // The editor may publish the active tab before its shortcut is committed.
                guard let owner = libraries.first(where: { $0 === lib && $0.sidebarEntry(for: url) != nil }) ??
                        libraries.first(where: { $0.sidebarEntry(for: url) != nil }),
                      let f = owner.sidebarEntry(for: url) else { activeFile = nil; return }
                if grouped { tree.expandItem(node(.root, in: owner)) }
                if let id = f.categoryID { reveal(id, owner: owner, in: tree) }
                let entry = node(.file(f.id), in: owner)
                let row = tree.row(forItem: entry)
                if row >= 0 {
                    tree.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
                    tree.scrollRowToVisible(row)
                    let previousTarget = sidebar.selectedCategory
                    Task { [weak self, weak tree] in
                        guard let self, let tree, sidebar.activeFile == url, sidebar.selectedCategory == previousTarget,
                              tree.numberOfSelectedRows == 1, (tree.item(atRow: tree.selectedRow) as? NoteNode) === entry else { return }
                        focus(owner)
                        updateSelectedCategory(in: tree)
                    }
                }
            }
            activeFile = sidebar.activeFile
        }

        private func restoreExpandedChildren(of parent: UUID?, owner: NotesLibrary, in tree: NSOutlineView) {
            let categories = owner.sidebarCategoryChildren
            var pending = categories[parent] ?? []
            while let id = pending.popLast() {
                guard expanded[owner.workspaceID]?.contains(id) == true else { continue }
                tree.expandItem(node(.category(id), in: owner))
                pending.append(contentsOf: categories[id] ?? [])
            }
        }

        func outlineViewItemDidExpand(_ notification: Notification) {
            guard !restoringExpansion, let tree = notification.object as? NSOutlineView,
                  let entry = notification.userInfo?["NSObject"] as? NoteNode else { return }
            let owner = entry.library, key = owner.workspaceID
            if entry.key == .root { collapsed.remove(key) }
            if let id = entry.key.categoryID, expanded[key, default: []].insert(id).inserted {
                owner.saveExpandedCategories(expanded[key] ?? [])
            }
            restoringExpansion = true
            restoreExpandedChildren(of: entry.key.categoryID, owner: owner, in: tree)
            restoringExpansion = false
        }

        func outlineViewItemDidCollapse(_ notification: Notification) {
            guard !restoringExpansion, let tree = notification.object as? NSOutlineView,
                  let entry = notification.userInfo?["NSObject"] as? NoteNode else { return }
            let owner = entry.library, key = owner.workspaceID
            if entry.key == .root { collapsed.insert(key); return }
            guard let id = entry.key.categoryID else { return }
            Task { [weak self, weak tree] in
                guard let self, let tree, tree.row(forItem: entry) >= 0, !tree.isItemExpanded(entry),
                      expanded[key]?.remove(id) != nil else { return }
                owner.saveExpandedCategories(expanded[key] ?? [])
            }
        }

        private func reveal(_ id: UUID, owner: NotesLibrary? = nil, in tree: NSOutlineView) {
            let owner = owner ?? lib
            if grouped { tree.expandItem(node(.root, in: owner)) }
            var path: [UUID] = []
            var seen = Set<UUID>()
            var current: UUID? = id
            while let id = current, let c = owner.categoriesByID[id], seen.insert(id).inserted {
                path.append(id)
                current = c.parentID
            }
            for id in path.reversed() { tree.expandItem(node(.category(id), in: owner)) }
        }

        func outlineView(_ outlineView: NSOutlineView, numberOfChildrenOfItem item: Any?) -> Int {
            if grouped && item == nil { return libraries.count }
            let entry = item as? NoteNode
            if case .file = entry?.key { return 0 }
            let owner = entry?.library ?? lib, parent = entry?.key.categoryID
            return (owner.sidebarCategoryChildren[parent]?.count ?? 0) + (owner.sidebarFileChildren[parent]?.count ?? 0)
        }

        func outlineView(_ outlineView: NSOutlineView, child index: Int, ofItem item: Any?) -> Any {
            if grouped && item == nil { return node(.root, in: libraries[index]) }
            let entry = item as? NoteNode
            let owner = entry?.library ?? lib, parent = entry?.key.categoryID
            let children = owner.sidebarCategoryChildren[parent, default: []]
            if index < children.count { return node(.category(children[index]), in: owner) }
            return node(.file(owner.sidebarFileChildren[parent, default: []][index - children.count]), in: owner)
        }
        func outlineView(_ outlineView: NSOutlineView, isItemExpandable item: Any) -> Bool {
            switch (item as? NoteNode)?.key {
            case .category, .root: return true
            default: return false
            }
        }

        func outlineView(_ tree: NSOutlineView, viewFor tableColumn: NSTableColumn?, item: Any) -> NSView? {
            guard let n = item as? NoteNode else { return nil }
            let cell = (tree.makeView(withIdentifier: .init("entry"), owner: self) as? NoteCell) ?? NoteCell()
            let lib = n.library
            cell.more.isHidden = n.key != .root
            cell.showMenu = n.key == .root ? { [weak tree, weak cell, weak n] in
                guard let tree = tree as? NoteTreeView, let cell, let n else { return }
                let row = tree.row(forItem: n)
                guard row >= 0 else { return }
                tree.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
                tree.rowMenu?(row)?.popUp(positioning: nil, at: NSPoint(x: 0, y: cell.more.bounds.height), in: cell.more)
            } : nil
            cell.textField?.font = .systemFont(ofSize: 13, weight: n.key == .root ? .semibold : .regular)
            switch n.key {
            case .root:
                guard let root = lib.workspace else { return nil }
                cell.textField?.stringValue = group?.title(for: root) ?? root.lastPathComponent
                cell.imageView?.image = NSImage(systemSymbolName: "folder.fill", accessibilityDescription: "工作目录")
                let colors: [NSColor] = [.systemBlue, .systemPurple, .systemOrange, .systemGreen]
                cell.imageView?.contentTintColor = colors[(libraries.firstIndex { $0 === lib } ?? 0) % colors.count]
                cell.count.stringValue = ""
                cell.toolTip = root.path
            case .category(let id):
                guard let c = lib.categoriesByID[id] else { return nil }
                cell.textField?.stringValue = c.name
                cell.imageView?.image = NSImage(systemSymbolName: c.icon, accessibilityDescription: nil)
                cell.imageView?.contentTintColor = NSColor(CategoryArtwork.tint(hex: c.colorHex, colorScheme: host.scheme))
                cell.count.stringValue = String(lib.sidebarFileChildren[id]?.count ?? 0)
                cell.toolTip = nil
            case .file(let id):
                guard let f = lib.filesByID[id] else { return nil }
                cell.textField?.stringValue = f.name
                cell.imageView?.image = f.isShortcut
                    ? NSImage(systemSymbolName: "link", accessibilityDescription: "原文件入口")
                    : fileIcon(for: f.fileURL)
                cell.imageView?.contentTintColor = f.isShortcut ? .systemTeal : nil
                cell.count.stringValue = ""
                cell.toolTip = f.isShortcut ? "原文件入口 · \(f.fileURL.path)" : f.fileURL.path
            }
            return cell
        }

        private func fileIcon(for file: URL) -> NSImage? {
            let systemIcon = NSWorkspace.shared.icon(forFile: file.path)
            let symbol: String
            switch file.pathExtension.lowercased() {
            case "html", "htm": symbol = "chevron.left.forwardslash.chevron.right"
            case "md", "markdown", "mdx": symbol = "doc.richtext"
            case "drawio", "dio": symbol = "point.3.connected.trianglepath.dotted"
            case "png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "tiff": symbol = "photo"
            default: return systemIcon
            }
            guard let generic = Self.genericFileIcon, systemIcon.tiffRepresentation == generic else {
                return systemIcon
            }
            return NSImage(systemSymbolName: symbol, accessibilityDescription: nil) ?? systemIcon
        }

        func activate(_ row: Int, in tree: NoteTreeView) {
            guard row >= 0, let node = tree.item(atRow: row) as? NoteNode else { return }
            focus(node.library)
            switch node.key {
            case .file(let id):
                if let file = lib.filesByID[id] { sidebar.onOpen(file) }
            case .root, .category:
                if tree.isItemExpanded(node) { tree.collapseItem(node) } else { tree.expandItem(node) }
            }
        }

        func outlineViewSelectionDidChange(_ notification: Notification) {
            guard !updatingTree, let tree = notification.object as? NSOutlineView else { return }
            if let first = selectedNodes(in: tree).first { focus(first.library) }
            updateSelectedCategory(in: tree)
            publishSelection(in: tree)
        }

        private func publishSelection(in tree: NSOutlineView) {
            let ids: [UUID] = selectedNodes(in: tree).compactMap {
                if case .file(let id) = $0.key { return id }
                return nil
            }
            let urls = selectedNodes(in: tree).compactMap { entry -> URL? in
                guard case .file(let id) = entry.key else { return nil }
                return entry.library.filesByID[id]?.fileURL
            }
            sidebar.onSelectedURLs(urls.count > 1 ? urls : [])
            sidebar.onSelectedFiles(ids.count > 1 ? ids : [])
        }

        private func updateSelectedCategory(in tree: NSOutlineView) {
            let targets = Set(selectedNodes(in: tree).map { $0.library === lib ? category(for: $0.key) : nil })
            let target = targets.count == 1 ? targets.first ?? nil : nil
            if sidebar.selectedCategory != target { sidebar.selectedCategory = target }
        }

        private func category(for row: NoteRow) -> UUID? {
            switch row {
            case .root: return nil
            case .file(let id): return lib.filesByID[id]?.categoryID
            case .category(let id): return id
            }
        }
        private func selectedNodes(in tree: NSOutlineView) -> [NoteNode] {
            tree.selectedRowIndexes.compactMap { tree.item(atRow: $0) as? NoteNode }
        }

        private func localSelection(_ tree: NSOutlineView) -> Bool {
            selectedNodes(in: tree).allSatisfy { $0.library === lib && $0.key != .root }
        }

        func removeSelection(in tree: NoteTreeView) {
            guard localSelection(tree) else { return }
            let selection = draggedSelection(in: tree).selection
            if lib.workspace != nil, !selection.files.isEmpty {
                let shortcuts = selection.files.filter { lib.filesByID[$0]?.isShortcut == true }
                if shortcuts.isEmpty {
                    sidebar.onFileAction(.trash(selection.files))
                } else if shortcuts == selection.files {
                    sidebar.confirmRemoval(NotesSelection(files: shortcuts), in: tree.window)
                } else {
                    lib.error = "同时选中了原文件入口和库内文件，请用右键菜单分别处理。"
                }
            } else {
                sidebar.confirmRemoval(selection, in: tree.window)
            }
        }

        func menu(_ row: Int, in tree: NoteTreeView) -> NSMenu? {
            if row < 0 { return sidebar.menu() }
            guard let entry = tree.item(atRow: row) as? NoteNode else { return nil }
            focus(entry.library)
            if entry.key == .root, let root = entry.library.workspace {
                sidebar.selectedCategory = nil
                let menu = sidebar.menu()
                menu.addItem(.separator())
                for (title, handler) in [("在访达中显示", { _ = NSWorkspace.shared.open(root) }),
                                         ("移除工作目录…", { self.sidebar.onWorkspace(.remove(root)) })] {
                    let item = NotesMenuItem(title: title, action: #selector(NotesMenuItem.run), keyEquivalent: "")
                    item.target = item
                    item.handler = handler
                    menu.addItem(item)
                }
                return menu
            }
            guard localSelection(tree) else { return nil }
            let items = draggedSelection(in: tree)
            let remove = { [weak tree] (selection: NotesSelection) in
                self.sidebar.confirmRemoval(selection, in: tree?.window)
            }
            let destinations = moveMenu(for: items, in: tree)
            if tree.numberOfSelectedRows > 1 {
                return sidebar.menu(batch: items.selection, moveMenu: destinations, onRemove: remove)
            }
            switch entry.key {
            case .root: return nil
            case .file(let id):
                return lib.filesByID[id].map { sidebar.menu(file: $0, moveMenu: destinations, onRemove: remove) }
            case .category(let id):
                return lib.categoriesByID[id].map { sidebar.menu(category: $0, moveMenu: destinations, onRemove: remove) }
            }
        }

        private func moveMenu(for items: DragSelection, in tree: NoteTreeView) -> NSMenu? {
            guard !sidebar.importing, !host.categorySameLevelOnly || items.categories.isEmpty else { return nil }
            let menu = NSMenu()
            func addDestination(_ title: String, _ category: UUID?, to menu: NSMenu) {
                let destination = NotesDropDestination.category(category)
                guard canMove(items, to: destination) else { return }
                let item = NotesMenuItem(title: title, action: #selector(NotesMenuItem.run), keyEquivalent: "")
                item.target = item
                item.handler = { [weak self, weak tree] in
                    guard let self, let tree else { return }
                    move(items, to: destination, in: tree)
                }
                menu.addItem(item)
            }

            func addCategory(_ id: UUID, to menu: NSMenu) {
                guard let category = lib.categoriesByID[id] else { return }
                let children = categories[id] ?? []
                if children.isEmpty {
                    addDestination(category.name, id, to: menu)
                    return
                }
                let submenu = NSMenu()
                addDestination("移到「\(category.name)」", id, to: submenu)
                if !submenu.items.isEmpty { submenu.addItem(.separator()) }
                for child in children { addCategory(child, to: submenu) }
                if submenu.items.last?.isSeparatorItem == true { submenu.removeItem(at: submenu.items.count - 1) }
                guard !submenu.items.isEmpty else { return }
                let item = NSMenuItem(title: category.name, action: nil, keyEquivalent: "")
                item.submenu = submenu
                menu.addItem(item)
            }

            addDestination("根层", nil, to: menu)
            if !menu.items.isEmpty { menu.addItem(.separator()) }
            for id in categories[nil] ?? [] { addCategory(id, to: menu) }
            if menu.items.last?.isSeparatorItem == true { menu.removeItem(at: menu.items.count - 1) }
            return menu.items.isEmpty ? nil : menu
        }

        private func draggedSelection(in tree: NSOutlineView) -> DragSelection {
            let entries = selectedNodes(in: tree)
            let files = entries.compactMap { item -> UUID? in
                if case .file(let id) = item.key { return id }
                return nil
            }
            return DragSelection(files: Set(files), categories: entries.compactMap { $0.key.categoryID },
                                 workspace: lib.workspace)
        }

        func dragWriter(in tree: NoteTreeView) -> NSPasteboardWriting? {
            guard sidebar.isVisible, lib.isLoaded, !sidebar.importing, localSelection(tree), tree.numberOfSelectedRows > 0,
                  let data = try? JSONEncoder().encode(draggedSelection(in: tree)) else { return nil }
            let writer = NSPasteboardItem()
            writer.setData(data, forType: Self.selectionType)
            return writer
        }

        private func canMove(_ items: DragSelection, to destination: NotesDropDestination) -> Bool {
            guard items.workspace == lib.workspace else { return false }
            if case .category = destination, host.categorySameLevelOnly, !items.categories.isEmpty { return false }
            return lib.canMoveSelection(items.selection, categoryOrder: items.categories, to: destination)
        }

        private func dropDestination(at point: NSPoint, in tree: NSOutlineView, items: DragSelection?,
                                     proposedItem: Any?, proposedIndex: Int) -> (NotesDropDestination, Int?) {
            let row = tree.row(at: point)
            if let items, items.files.isEmpty, !items.categories.isEmpty {
                if row >= 0, let id = (tree.item(atRow: row) as? NoteNode)?.key.categoryID,
                   let category = lib.categoriesByID[id], let siblings = categories[category.parentID],
                   let siblingIndex = siblings.firstIndex(of: id) {
                    let frame = tree.rect(ofRow: row)
                    let edge = frame.height / 4
                    if point.y < frame.minY + edge {
                        return insertion(in: category.parentID, at: siblingIndex, for: items)
                    }
                    if point.y >= frame.maxY - edge {
                        // The lower edge inserts after the category's entire branch.
                        return insertion(in: category.parentID, at: siblingIndex + 1, for: items)
                    }
                    return (.category(id), nil)
                }
                if row >= 0, proposedIndex >= 0, proposedItem == nil || proposedItem is NoteNode {
                    let parent = (proposedItem as? NoteNode)?.key.categoryID
                    let count = categories[parent]?.count ?? 0
                    if proposedIndex <= count { return insertion(in: parent, at: proposedIndex, for: items) }
                }
            }
            let target = row >= 0 ? (tree.item(atRow: row) as? NoteNode).flatMap { category(for: $0.key) } : nil
            return (.category(target), nil)
        }

        private func insertion(in parent: UUID?, at index: Int, for items: DragSelection) -> (NotesDropDestination, Int?) {
            let moving = Set(items.categories)
            let siblings = categories[parent, default: []]
            let anchor = siblings[index...].first { !moving.contains($0) }
            return (.before(anchor, in: parent), index)
        }

        func outlineView(_ tree: NSOutlineView, validateDrop info: NSDraggingInfo, proposedItem item: Any?,
                         proposedChildIndex index: Int) -> NSDragOperation {
            validatedDrop = nil
            guard sidebar.isVisible, lib.isLoaded, !sidebar.importing else { return [] }
            let board = info.draggingPasteboard
            let local = info.draggingSource as? NSOutlineView === tree
            let items: DragSelection?
            if local {
                guard let data = board.data(forType: Self.selectionType),
                      let decoded = try? JSONDecoder().decode(DragSelection.self, from: data) else { return [] }
                items = decoded
            } else {
                guard board.availableType(from: [.fileURL]) != nil else { return [] }
                items = nil
            }
            let point = tree.convert(info.draggingLocation, from: nil)
            let row = tree.row(at: point)
            if row >= 0, let target = tree.item(atRow: row) as? NoteNode, target.library !== lib {
                if local { return [] }
                focus(target.library)
            }
            let (destination, insertionIndex) = dropDestination(at: point, in: tree, items: items,
                                                                proposedItem: item, proposedIndex: index)
            if let items, !canMove(items, to: destination) { return [] }

            switch destination {
            case .before(_, let parent):
                guard let insertionIndex else { return [] }
                tree.setDropItem(parent.map { node(.category($0)) } ?? (grouped ? node(.root) : nil), dropChildIndex: insertionIndex)
            case .category(let category):
                if let category {
                    tree.setDropItem(node(.category(category)), dropChildIndex: NSOutlineViewDropOnItemIndex)
                } else {
                    let root = grouped ? node(.root) : nil
                    tree.setDropItem(root, dropChildIndex: outlineView(tree, numberOfChildrenOfItem: root))
                }
            }
            validatedDrop = ValidatedDrop(sequence: info.draggingSequenceNumber, destination: destination,
                                          items: items, workspace: lib.workspace)
            return local ? .move : .copy
        }

        func outlineView(_ tree: NSOutlineView, acceptDrop info: NSDraggingInfo, item: Any?, childIndex index: Int) -> Bool {
            let drop = validatedDrop
            validatedDrop = nil
            guard sidebar.isVisible, lib.isLoaded, !sidebar.importing, let drop,
                  drop.sequence == info.draggingSequenceNumber, drop.workspace == lib.workspace else { return false }
            if let items = drop.items {
                guard canMove(items, to: drop.destination) else { return false }
                move(items, to: drop.destination, in: tree)
                return true
            }
            guard case .category(let category) = drop.destination,
                  category == nil || category.flatMap({ lib.categoriesByID[$0] }) != nil else { return false }
            let urls = info.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
            return sidebar.onDrop(urls, category)
        }

        private func move(_ items: DragSelection, to destination: NotesDropDestination, in tree: NSOutlineView) {
            Task { [weak tree] in
                guard canMove(items, to: destination),
                      await lib.moveSelection(items.selection, categoryOrder: items.categories, to: destination),
                      let tree, items.workspace == lib.workspace else { return }
                update(host, tree)
                if let parent = destination.parentID { reveal(parent, in: tree) }
                let selected = items.categories.map { node(.category($0)) } + items.files.map { node(.file($0)) }
                let rows = IndexSet(selected.map { tree.row(forItem: $0) }.filter { $0 >= 0 })
                tree.selectRowIndexes(rows, byExtendingSelection: false)
                if let first = rows.first { tree.scrollRowToVisible(first) }
                updateSelectedCategory(in: tree)
            }
        }

    }
}

private final class NoteCell: NSTableCellView {
    let count = NSTextField(labelWithString: "")
    let more = NSButton()
    var showMenu: (() -> Void)?
    @objc private func openRootMenu() { showMenu?() }
    private let content = NSStackView()

    func containsItem(at point: NSPoint, in tree: NSOutlineView) -> Bool {
        content.frame.insetBy(dx: -3, dy: -4).contains(convert(point, from: tree))
    }

    init() {
        super.init(frame: .zero)
        identifier = .init("entry")
        let icon = NSImageView()
        icon.symbolConfiguration = .init(pointSize: 15, weight: .regular)
        let name = NSTextField(labelWithString: "")
        name.font = .systemFont(ofSize: 13)
        name.lineBreakMode = .byTruncatingMiddle
        name.setContentHuggingPriority(.defaultLow, for: .horizontal)
        name.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        count.font = .systemFont(ofSize: 12)
        count.textColor = .secondaryLabelColor
        content.addArrangedSubview(icon)
        content.addArrangedSubview(name)
        content.addArrangedSubview(count)
        content.spacing = 6
        addSubview(content)
        more.isBordered = false
        more.image = NSImage(systemSymbolName: "ellipsis", accessibilityDescription: "管理工作目录")
        more.toolTip = "管理工作目录"
        more.target = self
        more.action = #selector(openRootMenu)
        more.isHidden = true
        addSubview(more)
        more.translatesAutoresizingMaskIntoConstraints = false
        content.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            more.trailingAnchor.constraint(equalTo: trailingAnchor),
            more.centerYAnchor.constraint(equalTo: centerYAnchor),
            more.widthAnchor.constraint(equalToConstant: 22),
            more.heightAnchor.constraint(equalToConstant: 22),
            icon.widthAnchor.constraint(equalToConstant: 18),
            icon.heightAnchor.constraint(equalTo: icon.widthAnchor),
            content.leadingAnchor.constraint(equalTo: leadingAnchor),
            content.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -22),
            content.centerYAnchor.constraint(equalTo: centerYAnchor)
        ])
        imageView = icon
        textField = name
    }
    required init?(coder: NSCoder) { nil }
}
