import Foundation
import JavaScriptCore

/// Tracks source-to-copy mappings for a single import, including files selected alongside a note.
final class WorkspaceAttachments {
    typealias MarkdownCopy = (source: URL, target: URL)

    private let root: URL
    var copies: [String: URL] = [:]
    private var context: JSContext?

    init(root: URL) { self.root = root }

    private func parser() throws -> JSContext {
        if let context { return context }
        guard let script = Bundle.main.url(forResource: "markdown-attachments", withExtension: "js")
                ?? Bundle.module.url(forResource: "markdown-attachments", withExtension: "js"),
              let js = JSContext() else { throw NotesIndexError("无法载入 Markdown 附件解析器。") }
        js.evaluateScript(try String(contentsOf: script, encoding: .utf8))
        if let error = js.exception { throw NotesIndexError(error.toString()) }
        context = js
        return js
    }

    @discardableResult
    func rewrite(_ source: URL, at target: URL, created: inout [URL],
                 copyLinkedMarkdown: Bool = false) throws -> [MarkdownCopy] {
        guard WorkspaceFiles.extensions.contains(source.pathExtension.lowercased()) else { return [] }
        let data = try Data(contentsOf: target)
        guard let markdown = String(data: data, encoding: .utf8) else { return [] }
        let js = try parser()
        let parent = target.deletingLastPathComponent()
        let originalParent = source.deletingLastPathComponent()
        let workspacePath = root.path
        let workspacePrefix = workspacePath + "/"
        var assets: URL?
        var added: [String: URL] = [:]
        var linkedMarkdown: [MarkdownCopy] = []
        var failure: Error?

        func relativePath(to file: URL) -> String {
            let base = parent.pathComponents
            let parts = file.pathComponents
            let common = zip(base, parts).prefix(while: { $0.0 == $0.1 }).count
            let relative = Array(repeating: "..", count: base.count - common) + parts.dropFirst(common)
            return relative.isEmpty ? "." : relative.joined(separator: "/")
        }

        let relocate: @convention(block) (String) -> String? = { [unowned self] path in
            guard failure == nil else { return nil }
            let file = URL(fileURLWithPath: path, relativeTo: originalParent)
                .resolvingSymlinksInPath().standardizedFileURL
            guard let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .isDirectoryKey]) else { return nil }
            if copyLinkedMarkdown, values.isDirectory == true {
                let isInWorkspace = file.path == workspacePath || file.path.hasPrefix(workspacePrefix)
                return isInWorkspace ? relativePath(to: file) : file.path
            }
            guard values.isRegularFile == true else { return nil }
            let copy: URL
            do {
                if let existing = self.copies[file.path] ?? added[file.path] {
                    copy = existing
                } else if (try? WorkspaceFiles.relative(file, in: self.root)) != nil {
                    copy = file
                } else {
                    guard !file.path.hasPrefix(workspacePrefix) else { return nil }
                    if WorkspaceFiles.extensions.contains(file.pathExtension.lowercased()) {
                        guard copyLinkedMarkdown else { return nil }
                        copy = WorkspaceFiles.unique(file.lastPathComponent, at: self.root)
                        try WorkspaceFiles.manager.copyItem(at: file, to: copy)
                        linkedMarkdown.append((file, copy))
                    } else {
                        if assets == nil {
                            let name = target.deletingPathExtension().lastPathComponent + ".assets"
                            let folder = WorkspaceFiles.unique(name, at: parent)
                            try WorkspaceFiles.manager.createDirectory(at: folder, withIntermediateDirectories: false)
                            assets = folder
                        }
                        guard let assets else { return nil }
                        copy = WorkspaceFiles.unique(file.lastPathComponent, at: assets)
                        try WorkspaceFiles.manager.copyItem(at: file, to: copy)
                    }
                    added[file.path] = copy
                }
                return relativePath(to: copy)
            } catch {
                failure = error
                return nil
            }
        }
        // Publish copies for later notes only after this note has been written successfully.
        do {
            let result = js.objectForKeyedSubscript("rewriteMarkdownAttachments").call(withArguments: [markdown, relocate])
            if let failure { throw failure }
            if let error = js.exception { throw NotesIndexError(error.toString()) }
            guard let text = result?.toString() else { throw NotesIndexError("无法改写附件路径。") }
            if !text.utf8.elementsEqual(markdown.utf8) { try Data(text.utf8).write(to: target, options: .atomic) }
            if let assets { created.append(assets) }
            created.append(contentsOf: linkedMarkdown.map(\.target))
            copies.merge(added) { existing, _ in existing }
            return linkedMarkdown
        } catch {
            if let assets { try? WorkspaceFiles.manager.removeItem(at: assets) }
            for note in linkedMarkdown.reversed() { try? WorkspaceFiles.manager.removeItem(at: note.target) }
            throw error
        }
    }
}
