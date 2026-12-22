import AppKit
import NotesContentFeature

extension PageWorkspace {
    public func openOriginal(_ url: URL, category: UUID? = nil, addingPreview: Bool = false, target: UUID? = nil) async throws {
        let group = WorkspaceGroup.shared
        await group.load()
        let owner = group.owner(of: url) ?? group.active
        try await openOriginal(url, category: owner === group.active ? category : nil, library: owner,
                               addingPreview: addingPreview, target: target)
        group.focus(owner)
    }

    func openOriginal(_ url: URL, category: UUID?, library: NotesLibrary, addingPreview: Bool = false,
                      target: UUID? = nil) async throws {
        await library.load()
        let workspace = library.workspaceID
        let source = url.resolvingSymlinksInPath().standardizedFileURL
        try NotesLibrary.validateOriginal(source)
        try await open(source, addingPreview: addingPreview, target: target)
        await library.rememberOriginal(source, to: category, in: workspace)
    }
}

@MainActor
final class NotesWindowLauncher {

    func open(_ file: URL) async throws {
        guard FileManager.default.fileExists(atPath: file.path),
              FileManager.default.isReadableFile(atPath: file.path) else {
            throw CocoaError(.fileReadNoSuchFile, userInfo: [NSLocalizedDescriptionKey: "文件不存在或无法读取，请重新定位原文件。"])
        }
        if ["html", "htm"].contains(file.pathExtension.lowercased()) {
            try await PageWorkspace.shared.open(file)
            return
        }
        guard let helper = NotesContentController.shared.runtimeURL else {
            throw CocoaError(.fileNoSuchFile, userInfo: [NSLocalizedDescriptionKey: "笔记组件尚未构建，请运行 make package。"])
        }
        let manifest = helper.appendingPathComponent("Contents/Resources/SupportedExtensions.json")
        let extensions = try JSONDecoder().decode([String].self, from: Data(contentsOf: manifest))
        if !Self.supports(file, extensions: extensions) {
            guard NSWorkspace.shared.open(file) else {
                throw CocoaError(.fileReadUnknown, userInfo: [NSLocalizedDescriptionKey: "无法用默认应用打开「\(file.lastPathComponent)」。"])
            }
            return
        }
        try await PageWorkspace.shared.open(file)
    }

    static func supports(_ file: URL, extensions: [String]) -> Bool {
        let name = file.lastPathComponent.lowercased()
        return extensions.contains { name.hasSuffix($0.lowercased()) }
    }
}
