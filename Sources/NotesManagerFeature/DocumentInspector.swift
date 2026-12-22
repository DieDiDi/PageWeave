import Foundation
import CryptoKit
import JavaScriptCore

/// Used only inside a worker task. No page scripts, filesystem APIs or network in this JS context.
final class DocumentInspector {
    static let markup = Set(["md","mdx","markdown","html","htm"])
    static let supported = markup.union(["css"])
    private var context: JSContext?
    private(set) var anchors: [String:Set<String>] = [:]

    private func parse(_ text: String, ext: String, structure: Bool) throws -> [String:Any] {
        if context == nil {
            var script = Bundle.main.url(forResource:"document-tools",withExtension:"js")
            #if DEBUG
            if script == nil {
                script = URL(fileURLWithPath:#filePath).deletingLastPathComponent().deletingLastPathComponent()
                    .deletingLastPathComponent().appendingPathComponent("build/document-tools.js")
            }
            #endif
            guard let script, let js = JSContext() else { throw NotesIndexError("缺少文档解析器。") }
            js.evaluateScript(try String(contentsOf:script,encoding:.utf8))
            if let error = js.exception { throw NotesIndexError(error.toString()) }
            context = js
        }
        guard let js = context else { throw NotesIndexError("无法初始化文档解析器。") }
        let value = js.objectForKeyedSubscript("DocumentTools").invokeMethod("inspect",
            withArguments:[text, ext, structure, !structure])
        if let error = js.exception { throw NotesIndexError(error.toString()) }
        guard let result = value?.toString()?.data(using:.utf8),
              let object = try JSONSerialization.jsonObject(with:result) as? [String:Any] else {
            throw NotesIndexError("文档解析失败。")
        }
        return object
    }

    static func normalized(_ text: String) -> String {
        String(text.trimmingPrefix("\u{FEFF}")).replacingOccurrences(of:"\r\n",with:"\n").replacingOccurrences(of:"\r",with:"\n")
    }

    static func revision(_ text: String) -> String {
        SHA256.hash(data:Data(text.utf8)).map { String(format:"%02x",$0) }.joined()
    }

    func outline(text: String, ext: String, args: [String:Any], offset: Int) throws -> [String:Any] {
        guard Self.markup.contains(ext) else { throw NotesIndexError("结构定位支持 Markdown 和 HTML。") }
        let result = try parse(text,ext:ext,structure:true)
        let tag = (args["tag"] as? String)?.lowercased()
        let kind = args["kind"] as? String
        let query = args["query"] as? String
        let entries = (result["entries"] as? [[String:Any]] ?? []).filter { row in
            if let tag, row["tag"] as? String != tag { return false }
            if let kind, row["kind"] as? String != kind { return false }
            if let query {
                return ["id","classes","label","tag"].contains {
                    (row[$0] as? String)?.localizedCaseInsensitiveContains(query) == true
                }
            }
            return true
        }
        var response = WorkspaceBatch.page(entries,offset:offset)
        response["revision"] = Self.revision(text)
        response["length"] = text.utf16.count
        return response
    }

    struct Reference {
        let source: String
        let path: String
        let kind: String
        let line: Int
        let status: String
        let fragment: String?
        var row: [String:Any] {
            var result: [String:Any] = ["source":source,"path":path,"kind":kind,"line":line,"status":status]
            result["fragment"] = fragment
            return result
        }
    }

    func links(root: URL, path: String) throws -> [Reference] {
        let file = try WorkspaceBatch.file(root,path)
        let ext = file.pathExtension.lowercased()
        guard Self.supported.contains(ext) else { return [] }
        let text = Self.normalized(try String(contentsOf:file,encoding:.utf8))
        let data = try parse(text,ext:ext,structure:false)
        anchors[path] = Set(data["anchors"] as? [String] ?? [])
        let base = data["base"] as? String ?? ""
        let parent = (path as NSString).deletingLastPathComponent
        func resolve(_ value: String, from directory: String) -> String? {
            let first = value.prefix { $0 != "#" && $0 != "?" }
            guard let decoded = String(first).removingPercentEncoding, !decoded.isEmpty,
                  !decoded.hasPrefix("/"), !decoded.contains("\\"), !decoded.contains(":"),
                  decoded.rangeOfCharacter(from:.controlCharacters) == nil else { return nil }
            var parts = directory.split(separator:"/").map(String.init)
            for part in decoded.split(separator:"/") {
                if part == "." { continue }
                if part == ".." {
                    guard !parts.isEmpty else { return nil }
                    parts.removeLast()
                } else if part.lowercased() == ".mdai" { return nil }
                else { parts.append(String(part)) }
            }
            return parts.joined(separator:"/")
        }
        var directory: String? = parent
        if !base.isEmpty {
            directory = resolve(base,from:parent).map { base.hasSuffix("/") || base == "." ? $0 : ($0 as NSString).deletingLastPathComponent }
        }
        return (data["refs"] as? [[String:Any]] ?? []).compactMap { ref in
            guard let input = ref["ref"] as? String, let kind = ref["kind"] as? String, let line = ref["line"] as? Int else { return nil }
            func link(_ to: String, _ status: String) -> Reference {
                let hash = input.firstIndex(of:"#")
                let fragment = hash.flatMap { String(input[input.index(after:$0)...]).removingPercentEncoding }
                return Reference(source:path,path:to,kind:kind,line:line,status:status,
                    fragment:status == "ok" && fragment?.isEmpty == false ? fragment : nil)
            }
            if input.range(of:"^(https?:)?//", options:[.regularExpression,.caseInsensitive]) != nil {
                // Do not expose credentials, query strings, or private URLs to the model.
                return link(URLComponents(string:input)?.host ?? "remote","external")
            }
            if input.hasPrefix("#"), base.isEmpty { return link(path,"ok") }
            guard let directory, var relative = resolve(input,from:directory), !relative.isEmpty else {
                return link("","out_of_scope")
            }
            if kind == "wiki", (relative as NSString).pathExtension.isEmpty,
               (try? WorkspaceBatch.file(root,relative+".md")) != nil { relative += ".md" }
            if (try? WorkspaceBatch.file(root,relative)) != nil { return link(relative,"ok") }
            let url = root.appendingPathComponent(relative)
            if (try? WorkspaceFiles.relative(url,in:root)) == nil { return link(relative,"blocked") }
            if (try? url.resourceValues(forKeys:[.isDirectoryKey]).isDirectory) == true { return link(relative,"directory") }
            return link(relative,"missing")
        }
    }
}
