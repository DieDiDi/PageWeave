import Foundation

/// A slot belongs to the layout, a URL to a tab. Moving a tab never duplicates its editor.
public struct DocumentPreviewLayout: Equatable {
    public enum Preset: String, CaseIterable, Identifiable, Sendable {
        case two, three, grid, wide
        public var id: Self { self }
        public var title: String {
            switch self {
            case .two: "双栏并排"
            case .three: "三栏并排"
            case .grid: "四宫格 · 2 × 2"
            case .wide: "主文在右，参考资料上下排列"
            }
        }
        var count: Int { self == .two ? 2 : self == .grid ? 4 : 3 }
    }

    public enum Axis { case horizontal, vertical }
    public enum Edge { case left, right, top, bottom }
    public struct Slot: Equatable, Identifiable {
        public let id = UUID()
        public internal(set) var file: URL?
    }
    public struct Cell: Identifiable {
        public let slot: Slot
        public let frame: CGRect
        public var id: UUID { slot.id }
    }
    public struct Divider: Identifiable {
        public struct ID: Hashable { let node: UUID; let index: Int }
        public let id: ID
        public let axis: Axis
        public let frame: CGRect
        let before: CGFloat
        let after: CGFloat
        let weight: CGFloat
    }
    public struct Geometry {
        public fileprivate(set) var cells = [Cell]()
        public fileprivate(set) var dividers = [Divider]()
    }

    private struct Node: Equatable {
        let id = UUID()
        var slot: Slot?
        var axis: Axis = .horizontal
        var children = [Node]()
        var weights = [CGFloat]()

        init(_ slot: Slot) { self.slot = slot }
        init(_ axis: Axis, _ children: [Node], weights: [CGFloat]? = nil) {
            self.axis = axis
            self.children = children
            self.weights = weights ?? Array(repeating: 1, count: children.count)
        }
        var slots: [Slot] { slot.map { [$0] } ?? children.flatMap(\.slots) }

        mutating func update(_ id: UUID, _ change: (inout Node) -> Void) {
            if self.id == id || slot?.id == id { change(&self); return }
            for i in children.indices { children[i].update(id, change) }
        }

        func deleting(_ target: UUID) -> Node? {
            if let slot { return slot.id == target ? nil : self }
            var result = self
            for i in children.indices.reversed() {
                if let node = children[i].deleting(target) {
                    result.children[i] = node
                } else {
                    result.children.remove(at: i)
                    result.weights.remove(at: i)
                }
            }
            return result.children.count > 1 ? result : result.children.first
        }

        func measure(_ rect: CGRect, gap: CGFloat, into result: inout Geometry) {
            if let slot { result.cells.append(Cell(slot: slot, frame: rect)); return }
            let horizontal = axis == .horizontal
            let length = horizontal ? rect.width : rect.height
            let spacing = min(gap, length / CGFloat(2 * children.count))
            let space = length - spacing * CGFloat(children.count - 1)
            let sum = weights.reduce(0, +)
            var cursor: CGFloat = 0
            var previous: CGFloat = 0
            var cumulative: CGFloat = 0
            func segment(_ offset: CGFloat, _ size: CGFloat) -> CGRect {
                horizontal
                    ? CGRect(x: rect.minX + offset, y: rect.minY, width: size, height: rect.height)
                    : CGRect(x: rect.minX, y: rect.minY + offset, width: rect.width, height: size)
            }
            for i in children.indices {
                cumulative += weights[i]
                let end = i == children.count - 1 ? length : min(length, (space * cumulative / sum).rounded() + spacing * CGFloat(i))
                let width = max(0, end - cursor)
                if i > 0 {
                    result.dividers.append(Divider(id: .init(node: id, index: i), axis: axis,
                        frame: segment(cursor - spacing, spacing), before: previous, after: width,
                        weight: weights[i - 1] + weights[i]))
                }
                children[i].measure(segment(cursor, width), gap: gap, into: &result)
                previous = width
                cursor = end + spacing
            }
        }
    }

    private var root: Node?
    public private(set) var preset: Preset?
    public init() {}
    public var slots: [Slot] {
        let list = root?.slots ?? []
        // Keep the reading order of a grid when changing to two or three columns.
        if preset == .grid && list.count == 4 { return [list[0], list[2], list[1], list[3]] }
        return list
    }
    public var files: [URL] { slots.compactMap(\.file) }

    public func geometry(in rect: CGRect, gap: CGFloat = 9) -> Geometry {
        var result = Geometry()
        root?.measure(rect, gap: gap, into: &result)
        return result
    }

    public mutating func resize(_ divider: Divider, by translation: CGFloat) {
        root?.update(divider.id.node) { node in
            let index = divider.id.index
            guard node.weights.indices.contains(index), index > 0 else { return }
            let length = divider.before + divider.after
            guard length > 0 else { return }
            let minimum = min(divider.axis == .horizontal ? 145.0 : 98.0, length / 3)
            let size = max(minimum, min(length - minimum, divider.before + translation))
            node.weights[index - 1] = divider.weight * size / length
            node.weights[index] = divider.weight - node.weights[index - 1]
        }
    }

    public mutating func reset(_ divider: Divider) {
        let wide = preset == .wide && root?.id == divider.id.node
        root?.update(divider.id.node) { node in
            node.weights = wide ? [0.41, 0.59] : Array(repeating: 1, count: node.children.count)
        }
    }

    mutating func arrange(_ choice: Preset, active: URL?, candidates: [URL]) {
        var seen = Set<URL>()
        var chosen = Array((files + candidates).filter { seen.insert($0).inserted }.prefix(choice.count))
        if let active, !chosen.contains(active) {
            if chosen.count == choice.count { chosen.removeLast() }
            chosen.append(active)
        }
        let previous = slots
        func cell(_ file: URL?) -> Node {
            if let file, let existing = previous.first(where: { $0.file == file }) { return Node(existing) }
            return Node(Slot(file: file))
        }
        if choice == .wide {
            let primary = active ?? chosen.first
            let references = chosen.filter { $0 != primary }
            root = Node(.horizontal, [
                Node(.vertical, [cell(references.first), cell(references.dropFirst().first)]),
                cell(primary)
            ], weights: [0.41, 0.59])
        } else {
            let cells = (0..<choice.count).map { cell($0 < chosen.count ? chosen[$0] : nil) }
            if choice == .grid {
                root = Node(.horizontal, [Node(.vertical, [cells[0], cells[2]]), Node(.vertical, [cells[1], cells[3]])])
            } else { root = Node(.horizontal, cells) }
        }
        preset = choice
    }

    /// A tab click replaces just the current slot. A drop either swaps tabs or splits the destination.
    mutating func place(_ file: URL, replacing current: URL?, target: UUID? = nil, edge: Edge? = nil, adding: Bool = false) {
        let list = slots
        if let from = list.first(where: { $0.file == file }) {
            if let target, let to = list.first(where: { $0.id == target }), target != from.id {
                root?.update(from.id) { $0.slot?.file = to.file }
                root?.update(to.id) { $0.slot?.file = file }
            }
            return
        }
        if root == nil { root = Node(Slot(file: file)); preset = nil; return }
        if let target, let to = list.first(where: { $0.id == target }) {
            if to.file == nil || edge == nil {
                root?.update(target) { $0.slot?.file = file }
            } else if let edge {
                split(target, file: file, edge: edge)
            }
        } else if let empty = list.first(where: { $0.file == nil }) {
            root?.update(empty.id) { $0.slot?.file = file }
        } else if adding, list.count < 4 {
            let layout: Preset = list.count == 1 ? .two : list.count == 2 ? .three : .grid
            arrange(layout, active: file, candidates: [file])
        } else if let destination = list.first(where: { $0.file == current }) ?? list.first {
            if adding { split(destination.id, file: file, edge: .bottom) }
            else { root?.update(destination.id) { $0.slot?.file = file } }
        }
    }

    private mutating func split(_ id: UUID, file: URL, edge: Edge) {
        root?.update(id) { old in
            let next = Node(Slot(file: file))
            old = Node(edge == .top || edge == .bottom ? .vertical : .horizontal,
                       edge == .top || edge == .left ? [next, old] : [old, next])
        }
        preset = nil
    }

    mutating func remove(_ id: UUID) {
        root = root?.deleting(id)
        preset = root?.axis == .horizontal && root?.children.count == 2 && root?.slots.count == 2 ? .two : nil
    }

    mutating func keepDropTarget() {
        if root == nil { root = Node(Slot(file: nil)) }
    }
}
