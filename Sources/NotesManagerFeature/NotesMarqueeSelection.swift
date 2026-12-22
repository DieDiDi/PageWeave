import AppKit

@MainActor
final class NotesMarqueeSelection {
    private enum Operation {
        case replace, extend, toggle
    }

    private let anchor: NSPoint
    private let initialSelection: IndexSet
    private let operation: Operation
    private let overlay = MarqueeOverlay(frame: .zero)

    init(anchor: NSPoint, initialSelection: IndexSet, modifiers: NSEvent.ModifierFlags) {
        self.anchor = anchor
        self.initialSelection = initialSelection
        if modifiers.contains(.command) {
            operation = .toggle
        } else if modifiers.contains(.shift) {
            operation = .extend
        } else {
            operation = .replace
        }
    }

    func update(to point: NSPoint, in outline: NSOutlineView) -> IndexSet {
        let rect = NSRect(x: min(anchor.x, point.x), y: min(anchor.y, point.y),
                          width: max(1, abs(point.x - anchor.x)), height: max(1, abs(point.y - anchor.y)))
        // Keep the overlay above the table as AppKit adds and reuses row views during scrolling.
        let container = (outline.enclosingScrollView?.contentView as NSView?) ?? outline
        if overlay.superview !== container {
            container.addSubview(overlay, positioned: .above, relativeTo: nil)
        }
        let frame = outline.convert(outline.visibleRect, to: container)
        if overlay.frame != frame { overlay.frame = frame }
        overlay.selectionRect = outline.convert(rect, to: overlay)

        let range = outline.rows(in: NSRect(x: outline.bounds.minX, y: rect.minY,
                                            width: outline.bounds.width, height: rect.height))
        let rows = range.length == 0 ? IndexSet() : IndexSet(integersIn: range.location..<NSMaxRange(range))
        switch operation {
        case .replace: return rows
        case .extend: return initialSelection.union(rows)
        case .toggle: return initialSelection.symmetricDifference(rows)
        }
    }

    func autoscrollDelta(at point: NSPoint, in outline: NSOutlineView) -> CGFloat {
        let viewport = outline.visibleRect
        let edge = min(24, viewport.height / 3)
        guard edge > 0 else { return 0 }
        let top = viewport.minY + edge
        let bottom = viewport.maxY - edge
        if point.y < top { return max(-18, (point.y - top) / 2) }
        if point.y > bottom { return min(18, (point.y - bottom) / 2) }
        return 0
    }

    func finish() {
        overlay.removeFromSuperview()
    }
}

private final class MarqueeOverlay: NSView {
    var selectionRect = NSRect.zero {
        didSet {
            if selectionRect != oldValue { needsDisplay = true }
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        let path = NSBezierPath(rect: selectionRect)
        NSColor.controlAccentColor.withAlphaComponent(0.15).setFill()
        path.fill()
        NSColor.controlAccentColor.withAlphaComponent(0.75).setStroke()
        path.lineWidth = 1
        path.stroke()
    }
}
