import Foundation
import NotesContentFeature

/// All editor ranges are half-open UTF-16 offsets in the LF-normalized source.
/// A revision is required for numeric offsets; literal queries must be unambiguous.
enum DocumentLocation {
    static func boundary(_ text: NSString, _ position: Int) -> Bool {
        guard position >= 0, position <= text.length else { return false }
        return position == text.length || !CFStringIsSurrogateLowCharacter(text.character(at: position))
    }

    static func locate(_ source: String, args: [String: Any], revision: String) throws -> Range<Int> {
        if let expected = args["revision"] as? String, expected != revision {
            throw NotesPluginPanelError("文档已变化，请重新获取结构或正文。")
        }
        let text = source as NSString
        if let literal = args["text"] as? String {
            guard !literal.isEmpty, args["from"] == nil, args["to"] == nil else {
                throw NotesPluginPanelError("请使用非空原文或源码起止位置中的一种。")
            }
            let needle = DocumentInspector.normalized(literal)
            let occurrence = args["occurrence"] as? Int
            guard !needle.isEmpty, occurrence ?? 1 > 0 else { throw NotesPluginPanelError("匹配序号从 1 开始。") }
            var start = 0, count = 0, selected: Range<Int>?
            while start < text.length {
                let match = text.range(of:needle, options:.literal, range:NSRange(location:start,length:text.length-start))
                if match.location == NSNotFound { break }
                count += 1
                if count > 1 && occurrence == nil {
                    throw NotesPluginPanelError("原文有多处匹配，请指定 occurrence 或使用文档结构中的位置。")
                }
                selected = match.location..<NSMaxRange(match)
                if occurrence == count { break }
                // Adjacent matches may overlap, e.g. two occurrences of "aa" in "aaa".
                start = match.location + 1
                if !boundary(text,start) { start += 1 }
            }
            guard let selected, occurrence == nil || occurrence == count else { throw NotesPluginPanelError("未找到指定原文。") }
            return selected
        }
        guard args["revision"] as? String == revision, args["occurrence"] == nil,
              let from = args["from"] as? Int, let to = args["to"] as? Int, from < to,
              boundary(text,from), boundary(text,to) else {
            throw NotesPluginPanelError("请提供同一版本的 revision、from、to，范围不能截断字符或超出正文。")
        }
        return from..<to
    }

    static func page(_ source: String, offset: Int) throws -> [String:Any] {
        let text = source as NSString
        guard boundary(text,offset) else { throw NotesPluginPanelError("读取起点超出正文或截断字符。") }
        var end = offset + min(60_000,text.length-offset)
        if !boundary(text,end) { end -= 1 }
        var result: [String:Any] = ["content":text.substring(with:NSRange(location:offset,length:end-offset)),
                                    "length":text.length,"revision":DocumentInspector.revision(source)]
        if end < text.length { result["nextOffset"] = end }
        return result
    }
}

extension WorkspaceFileRequest {
    @MainActor private func describeTab(_ file: URL, group: WorkspaceGroup) -> [String:Any] {
        var result: [String:Any] = ["tabID":OpenDocumentReferences.id(file),"name":file.lastPathComponent]
        if let root = group.owner(of:file)?.workspace, let path = try? WorkspaceFiles.relative(file,in:root) {
            result["workspace"] = WorkspaceGroup.key(root)
            result["path"] = path
        }
        return result
    }

    @MainActor private func documentTarget(group: WorkspaceGroup, editor: PageWorkspace) throws -> URL {
        if !path.isEmpty {
            guard args["tabID"] == nil else { throw NotesPluginPanelError("请使用 tabID 或工作目录路径中的一种。") }
            return try WorkspaceBatch.file(requestedRoot(group),path)
        }
        if let id = args["tabID"] as? String {
            guard let tab = editor.documents.first(where:{ OpenDocumentReferences.id($0.file) == id && $0.supportsPreview }) else {
                throw NotesPluginPanelError("标签页已关闭或不支持定位。")
            }
            // An inactive external tab grants metadata only, not background filesystem access.
            if editor.document?.file != tab.file {
                guard let root = group.owner(of:tab.file)?.workspace else {
                    throw NotesPluginPanelError("请先切换到工作目录外的文档。")
                }
                _ = try WorkspaceBatch.file(root,WorkspaceFiles.relative(tab.file,in:root))
            }
            return tab.file
        }
        guard let current = editor.document, current.supportsPreview else { throw NotesPluginPanelError("请先打开 Markdown 或 HTML 文档。") }
        return current.file
    }

    @MainActor func editorRequest(group: WorkspaceGroup, editor: PageWorkspace, generation: String) async throws -> [String:Any] {
        if action == .tabs {
            let rows = editor.documents.map { tab -> [String:Any] in
                var row = describeTab(tab.file,group:group)
                row["active"] = editor.document?.file == tab.file
                row["supportsLocation"] = tab.supportsPreview && (editor.document?.file == tab.file || row["workspace"] != nil)
                return row
            }
            return WorkspaceBatch.page(rows,offset:offset)
        }
        if action == .selection || action == .selections {
            guard let info = try await editor.activeDocumentSnapshot(), info.file == editor.document?.file else {
                return ["hasSelection":false, "entries":[]]
            }
            var row = describeTab(info.file,group:group)
            row["hasSelection"] = info.selection != nil
            row["cursor"] = info.cursor
            row["text"] = info.selection
            row["source"] = info.selectionSource
            row["previewUnmapped"] = info.previewUnmapped
            row["editable"] = info.editableSelection
            if let from = info.selectionFrom, let to = info.selectionTo {
                row["from"] = from
                row["to"] = to
                if info.canEditDocument { row["revision"] = DocumentInspector.revision(DocumentInspector.normalized(info.text)) }
            }
            if action == .selections { return ["entries":info.selection == nil ? [] : [row],"source":"live"] }
            return row
        }
        if action == .active && editor.document == nil { return ["active":false] }
        let file = try documentTarget(group:group,editor:editor)
        let ext = file.pathExtension.lowercased()
        guard DocumentInspector.markup.contains(ext) else { throw NotesPluginPanelError("仅支持 Markdown 和 HTML 文档。") }
        let live = editor.document?.file == file
        let source: String
        if live {
            source = try await editor.agentSource(for:file)
        } else {
            let root = try group.owner(of:file)?.workspace ?? requestedRoot(group)
            let relative = try WorkspaceFiles.relative(file,in:root)
            source = try await Task.detached(priority:.userInitiated) {
                let url = try WorkspaceBatch.file(root,relative)
                return DocumentInspector.normalized(try String(contentsOf:url,encoding:.utf8))
            }.value
        }
        guard group.generation == generation else { throw CancellationError() }
        var result = describeTab(file,group:group)
        result["source"] = live ? "editor" : "disk"
        if action == .active {
            result["active"] = true
            result.merge(try DocumentLocation.page(source,offset:offset)) { _,v in v }
        } else if action == .outline {
            let structure = try await Task.detached(priority:.userInitiated) {
                try DocumentInspector().outline(text:source,ext:ext,args:args,offset:offset)
            }.value
            result.merge(structure) { _,v in v }
        } else {
            let revision = DocumentInspector.revision(source)
            let range = try DocumentLocation.locate(source,args:args,revision:revision)
            if !live { try await editor.open(file) }
            guard group.generation == generation,
                  try await editor.locateSource(for:file,expected:source,range:range,select:action == .select) else {
                throw NotesPluginPanelError("文档或编辑器状态已变化，请重新定位。")
            }
            result["from"] = range.lowerBound
            result["to"] = range.upperBound
            result["revision"] = revision
            result["selected"] = action == .select
            result["revealed"] = true
        }
        return result
    }
}
