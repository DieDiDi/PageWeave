import AppKit
import SwiftUI
import NotesContentFeature

@MainActor final class PreviewDrag: ObservableObject {
    struct Target {
        var file: URL
        var slot: UUID
        var edge: DocumentPreviewLayout.Edge?
        var rect: CGRect
        var label: String
    }

    weak var canvas: PreviewCanvasView?
    @Published private(set) var target: Target?

    func destination(file: URL, location: CGPoint, cells: [DocumentPreviewLayout.Cell]) -> Target? {
        guard let cell = cells.first(where: { $0.frame.contains(location) }), cell.slot.file != file else { return nil }
        let rect = cell.frame
        if cell.slot.file == nil || cells.contains(where: { $0.slot.file == file }) {
            return Target(file: file, slot: cell.id, rect: rect, label: cell.slot.file == nil ? "加入预览" : "交换位置")
        }
        let x = (location.x - rect.minX) / rect.width, y = (location.y - rect.minY) / rect.height
        let edge: DocumentPreviewLayout.Edge
        let half: CGRect
        if min(y, 1 - y) < min(0.25, x, 1 - x) {
            edge = y < 0.5 ? .top : .bottom
            half = rect.divided(atDistance: rect.height / 2, from: y < 0.5 ? .minYEdge : .maxYEdge).slice
        } else {
            edge = x < 0.25 ? .left : .right
            half = rect.divided(atDistance: rect.width / 2, from: x < 0.25 ? .minXEdge : .maxXEdge).slice
        }
        return Target(file: file, slot: cell.id, edge: edge, rect: half, label: "分屏预览")
    }

    func gesture(_ file: URL, enabled: Bool = true) -> some Gesture {
        DragGesture(minimumDistance: 5, coordinateSpace: .global)
            .onChanged { [weak self] _ in
                guard enabled, let self, let canvas, let window = canvas.window else { return }
                let point = canvas.dragLocation ?? canvas.convert(window.convertPoint(fromScreen: NSEvent.mouseLocation), from: nil)
                target = destination(file: file, location: point, cells: canvas.cells)
            }
            .onEnded { [weak self] _ in
                guard let self else { return }
                defer { target = nil }
                if let target, target.file == file { canvas?.drop?(file, target.slot, target.edge) }
            }
    }
}

struct PreviewChoices: View {
    let workspace: PageWorkspace
    let add: (URL) -> Void
    let open: () -> Void

    var body: some View {
        let available = workspace.documents.filter { $0.supportsPreview && !workspace.previews.files.contains($0.file) }
        if !available.isEmpty {
            ForEach(available) { tab in
                Button(tab.file.lastPathComponent, systemImage: tab.html ? "chevron.left.forwardslash.chevron.right" : "doc.text") {
                    add(tab.file)
                }.help(tab.file.path)
            }
            Divider()
        }
        Button("打开原文件…", systemImage: "folder", action: open)
    }
}

struct PreviewLayoutTools: View {
    let workspace: PageWorkspace
    let choose: (DocumentPreviewLayout.Preset) -> Void
    let add: (URL) -> Void
    let open: () -> Void

    var body: some View {
        HStack(spacing: 4) {
            HStack(spacing: 1) {
                ForEach(DocumentPreviewLayout.Preset.allCases) { preset in
                    let selected = workspace.showsPreviews && workspace.previews.preset == preset
                    Button { choose(preset) } label: {
                        PreviewSymbol(preset: preset)
                            .stroke(style: StrokeStyle(lineWidth: 1.2, lineCap: .round, lineJoin: .round))
                            .frame(width: 16, height: 13)
                            .foregroundStyle(selected ? Color.accentColor : Color.primary.opacity(0.72))
                            .frame(width: 28, height: 22)
                            .background(selected ? Color(nsColor: .controlBackgroundColor) : .clear,
                                        in: RoundedRectangle(cornerRadius: 5))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(preset.title)
                    .accessibilityLabel(preset.title)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(2)
            .background(Color.primary.opacity(0.075), in: RoundedRectangle(cornerRadius: 7))
            Menu { PreviewChoices(workspace: workspace, add: add, open: open) } label: {
                Image(systemName: "plus").font(.system(size: 12, weight: .medium)).frame(width: 20, height: 24)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .accessibilityLabel("增加预览窗口")
            .help("增加预览窗口，也可拖入顶部标签")
        }
        .fixedSize()
    }
}

private struct PreviewSymbol: Shape {
    let preset: DocumentPreviewLayout.Preset
    func path(in rect: CGRect) -> Path {
        var path = Path(roundedRect: rect, cornerRadius: 2)
        func line(_ x1: CGFloat, _ y1: CGFloat, _ x2: CGFloat, _ y2: CGFloat) {
            path.move(to: CGPoint(x: x1 * rect.width, y: y1 * rect.height))
            path.addLine(to: CGPoint(x: x2 * rect.width, y: y2 * rect.height))
        }
        switch preset {
        case .two: line(0.5, 0, 0.5, 1)
        case .three: line(1/3, 0, 1/3, 1); line(2/3, 0, 2/3, 1)
        case .grid: line(0.5, 0, 0.5, 1); line(0, 0.5, 1, 0.5)
        case .wide: line(0.42, 0, 0.42, 1); line(0, 0.5, 0.42, 0.5)
        }
        return path
    }
}

struct PreviewBoard: View {
    @ObservedObject var workspace: PageWorkspace
    @ObservedObject var drag: PreviewDrag
    let visible: Bool
    let open: (UUID?) -> Void
    let failure: (Error) -> Void
    @State private var sourceWidth: CGFloat?
    @State private var sourceStart: CGFloat?
    @State private var initialDivider: DocumentPreviewLayout.Divider?
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        GeometryReader { proxy in
            let board = workspace.showsPreviews || workspace.document == nil
            let frames = PreviewFrames(size: proxy.size, layout: workspace.previews,
                                       split: workspace.showsPreviews && workspace.editMode, sourceWidth: sourceWidth)
            ZStack(alignment: .topLeading) {
                Color(white: scheme == .dark ? 0.14 : 0.98)
                PreviewCanvas(workspace: workspace, frames: frames, drag: drag, visible: visible) { file, point in
                    perform { try await workspace.activatePreview(file, point: point) }
                } drop: { file, slot, edge in
                    perform { try await workspace.showPreview(file, in: slot, edge: edge) }
                }
                .frame(width: proxy.size.width, height: proxy.size.height)
                if board {
                    ForEach(frames.board.cells) { cell in pane(cell) }
                    ForEach(frames.board.dividers) { divider in handle(divider) }
                    if let source = frames.source, let tab = workspace.document {
                        sourceHeader(tab, in: source)
                    }
                    if frames.board.cells.isEmpty && !workspace.documents.isEmpty && workspace.loadingView == nil {
                        empty(nil).frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                    if let target = drag.target {
                        RoundedRectangle(cornerRadius: 7)
                            .fill(Color.accentColor.opacity(0.12))
                            .strokeBorder(Color.accentColor, lineWidth: 2)
                            .overlay {
                                Text(target.label).font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(.white).padding(.horizontal, 12).padding(.vertical, 6)
                                    .background(Color.accentColor, in: Capsule())
                            }
                            .placed(target.rect)
                            .allowsHitTesting(false)
                    }
                }
            }
            .clipped()
        }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        Task { @MainActor in
            do { try await action() }
            catch is CancellationError { }
            catch { failure(error) }
        }
    }

    private func pane(_ cell: DocumentPreviewLayout.Cell) -> some View {
        let file = cell.slot.file
        let active = file != nil && workspace.document?.file == file
        let shape = RoundedRectangle(cornerRadius: 7)
        return ZStack(alignment: .topLeading) {
            if file == nil {
                shape.fill(Color(nsColor: .textBackgroundColor))
                empty(cell.id).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            HStack(spacing: 4) {
                if let file {
                    Button {
                        perform { try await workspace.activatePreview(file) }
                    } label: {
                        HStack(spacing: 7) {
                            Grip().fill(Color.secondary.opacity(0.68)).frame(width: 6, height: 11)
                            Image(systemName: ["htm","html"].contains(file.pathExtension.lowercased()) ?
                                  "chevron.left.forwardslash.chevron.right" : "doc.text")
                                .foregroundStyle(active ? Color.accentColor : Color.secondary)
                            Text(file.lastPathComponent)
                                .font(.system(size: 12, weight: active ? .semibold : .medium))
                                .lineLimit(1).truncationMode(.middle)
                            Spacer(minLength: 0)
                            if active, cell.frame.width > 230 {
                                Text(workspace.editMode ? "正在编辑" : "当前阅读")
                                    .foregroundStyle(Color.accentColor)
                                    .font(.system(size: 11, weight: .medium)).fixedSize()
                            }
                        }
                        .padding(.leading, 11)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .highPriorityGesture(drag.gesture(file))
                    .help(file.path + "\n拖动标题与其他窗口交换位置")
                    .accessibilityLabel("激活预览 " + file.lastPathComponent)
                    .accessibilityAddTraits(active ? .isSelected : [])
                } else {
                    Text("空白预览").font(.system(size: 12)).foregroundStyle(.secondary).padding(.leading, 12)
                    Spacer(minLength: 0)
                }
                if file != nil || workspace.previews.slots.count > 1 {
                    Button { perform { try await workspace.closePreview(cell.id) } } label: {
                        Image(systemName: "xmark").font(.system(size: 10, weight: .medium))
                            .frame(width: 25, height: 28).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .help("关闭预览，保留顶部标签")
                    .accessibilityLabel("关闭预览 " + (file?.lastPathComponent ?? "空白预览"))
                }
            }
            .padding(.trailing, 4)
            .frame(height: PreviewFrames.heading + 1)
            .background(active ? Color.accentColor.opacity(scheme == .dark ? 0.18 : 0.085) : Color.primary.opacity(0.025))
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(alignment: .bottom) { Divider() }
            .clipShape(UnevenRoundedRectangle(topLeadingRadius: 7, topTrailingRadius: 7))
            shape.strokeBorder(active ? Color.accentColor.opacity(0.82) : Color.primary.opacity(0.14),
                               lineWidth: active ? 1.3 : 1)
                .allowsHitTesting(false)
        }
        .placed(cell.frame)
    }

    private func empty(_ slot: UUID?) -> some View {
        VStack(spacing: 11) {
            Image(systemName: "rectangle.split.2x1").font(.system(size: 23)).foregroundStyle(.tertiary)
            Text("拖入标签或选择文档").font(.system(size: 12)).foregroundStyle(.secondary)
            Menu("增加预览") {
                PreviewChoices(workspace: workspace) { file in
                    perform { try await workspace.showPreview(file, in: slot) }
                } open: { open(slot) }
            }.fixedSize().controlSize(.small)
        }
    }

    private func handle(_ divider: DocumentPreviewLayout.Divider) -> some View {
        SplitHandle(horizontal: divider.axis == .horizontal, change: { delta in
            if initialDivider == nil { initialDivider = divider }
            workspace.resize(initialDivider ?? divider, by: delta)
        }, end: { initialDivider = nil }, reset: { workspace.reset(divider) })
        .placed(divider.frame)
    }

    private func sourceHeader(_ tab: PageWorkspace.Tab, in source: CGRect) -> some View {
        ZStack(alignment: .topLeading) {
            HStack(spacing: 8) {
                Text("源码").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary)
                Text(tab.file.lastPathComponent).lineLimit(1).truncationMode(.middle).font(.system(size: 12))
                Spacer(minLength: 0)
                if tab.html {
                    Text(workspace.dirty ? "未保存" : "已保存").font(.system(size: 11)).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 11)
            .frame(width: source.width, height: PreviewFrames.heading)
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(alignment: .bottom) { Divider() }
            .help(tab.file.path)
            .offset(x: source.minX)
            Divider().frame(width: 1, height: source.height).offset(x: source.minX)
            SplitHandle(horizontal: true, change: { delta in
                if sourceStart == nil { sourceStart = source.width }
                sourceWidth = (sourceStart ?? source.width) - delta
            }, end: { sourceStart = nil }, reset: { sourceWidth = nil })
            .frame(width: 9, height: source.height).offset(x: source.minX - 5)
        }
    }
}

private struct Grip: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        for x in [0,4] {
            for y in [0,4,8] { path.addEllipse(in: CGRect(x: x, y: y, width: 2, height: 2)) }
        }
        return path
    }
}

private struct SplitHandle: View {
    let horizontal: Bool
    let change: (CGFloat) -> Void
    let end: () -> Void
    let reset: () -> Void
    @State private var hovered = false
    @GestureState private var dragging = false

    var body: some View {
        Rectangle().fill(.clear)
            .overlay {
                if hovered || dragging {
                    Capsule().fill(Color.accentColor.opacity(dragging ? 0.85 : 0.48))
                        .frame(width: horizontal ? 3 : nil, height: horizontal ? nil : 3)
                }
            }
            .contentShape(Rectangle())
            .onHover { inside in
                hovered = inside
                if inside { (horizontal ? NSCursor.resizeLeftRight : NSCursor.resizeUpDown).set() }
                else if !dragging { NSCursor.arrow.set() }
            }
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .global)
                .updating($dragging) { _, state, _ in state = true }
                .onChanged { change(horizontal ? $0.translation.width : $0.translation.height) }
                .onEnded { _ in end() })
            .onTapGesture(count: 2, perform: reset)
            .help("拖动调整大小，双击恢复默认比例")
            .accessibilityLabel("调整分隔线")
    }
}

private extension View {
    func placed(_ rect: CGRect) -> some View {
        frame(width: rect.width, height: rect.height).clipped().offset(x: rect.minX, y: rect.minY)
    }
}
