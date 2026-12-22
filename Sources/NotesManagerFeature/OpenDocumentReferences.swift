import CryptoKit
import Foundation
import NotesContentFeature

enum OpenDocumentReferences {
    static func id(_ file: URL) -> String {
        SHA256.hash(data: Data(file.path.utf8)).description
    }

    // The panel can select opaque IDs from tabs or the current sidebar selection, never supply arbitrary file paths.
    @MainActor static func read(ids: [String], editor: PageWorkspace, root: URL?, sidebar: [URL] = [], group: WorkspaceGroup? = nil) async throws -> [[String: String]] {
        let selected = Set(ids)
        let tabs = editor.documents.filter(\.supportsPreview).map(\.file)
        var seen = Set<URL>()
        let urls = selected.isEmpty ? tabs : (tabs + sidebar).filter { selected.contains(id($0)) && seen.insert($0).inserted }
        guard selected.isEmpty || selected.count == urls.count else {
            throw NotesPluginPanelError("文档已关闭或已取消选择，请重新选择。")
        }
        var rows: [[String: String]] = []
        for url in urls {
            var row = ["id": id(url), "title": url.lastPathComponent]
            if let group { row["relativePath"] = group.reference(url) }
            else if let root { row["relativePath"] = try? WorkspaceFiles.relative(url, in: root) }
            if !selected.isEmpty {
                if editor.document?.file == url {
                    guard let snapshot = try await editor.activeDocumentSnapshot(), snapshot.file == url else {
                        throw NotesPluginPanelError("标签已切换，请重新选择。")
                    }
                    row["text"] = snapshot.text
                } else {
                    // Switching tabs saves the outgoing document. Bound inactive reads just like the live snapshot.
                    row["text"] = try await Task.detached(priority: .userInitiated) {
                        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                        guard values.isRegularFile == true, values.isSymbolicLink != true,
                              url.resolvingSymlinksInPath().standardizedFileURL.path == url.path else {
                            throw NotesPluginPanelError("文档路径已变化，请重新打开。")
                        }
                        let handle = try FileHandle(forReadingFrom: url)
                        defer { try? handle.close() }
                        let data = try handle.read(upToCount: 640_004) ?? Data()
                        let text = String(decoding: data, as: UTF8.self)
                        return text.utf16.count > 160_000 ? String(decoding: text.utf16.prefix(160_000), as: UTF16.self) + "\n[正文在这里截断]" : text
                    }.value
                }
                guard sidebar.contains(url) || editor.documents.contains(where: { $0.file == url }) else { throw CancellationError() }
            }
            rows.append(row)
        }
        return rows
    }
}
