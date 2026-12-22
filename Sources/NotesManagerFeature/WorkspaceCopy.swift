import Foundation

extension WorkspaceBatch {
    /// The manifest contains relative paths only. All data moves locally, including binary files.
    struct CopyPlan {
        let source: URL
        let destination: URL
        let folder: String
        let explicit: Set<String>
        var newFiles = [String](), reused = [String](), conflicts = [String]()
        var skipped = Set<String>()
        var totalBytes = 0
        var inputs = [String:FileStamp]()
        var existing = [String:FileStamp]()

        func outputPath(_ path: String) -> String { folder.isEmpty ? path : folder + "/" + path }

        func target(_ path: String, create: Bool, directories: inout [URL]) throws -> URL {
            let relative = outputPath(path)
            _ = try WorkspaceFileRequest("workspace_write",["path":relative])
            _ = try WorkspaceFileRequest("workspace_list",[:]).resolve(destination)
            var dir = destination
            for part in relative.split(separator:"/").dropLast() {
                dir.appendPathComponent(String(part),isDirectory:true)
                let type = try? manager.attributesOfItem(atPath:dir.path)[.type] as? FileAttributeType
                if type == nil {
                    if create {
                        try manager.createDirectory(at:dir,withIntermediateDirectories:false)
                        directories.append(dir)
                    }
                } else if type != .typeDirectory { throw NotesIndexError("目标路径含链接或非目录：\(relative)") }
            }
            let url = destination.appendingPathComponent(relative,isDirectory:false)
            _ = try WorkspaceFiles.relative(url,in:destination)
            return url
        }

        func summary(dryRun: Bool) -> [String:Any] {
            ["sourceWorkspace":WorkspaceGroup.key(source),"destinationWorkspace":WorkspaceGroup.key(destination),
             "destinationFolder":folder,"dryRun":dryRun,"planned":newFiles.count,"copied":dryRun ? 0 : newFiles.count,
             "source":"disk","requested":explicit.count,"attachments":inputs.count-explicit.count,
             "bytes":totalBytes,"reused":reused.count,"conflicts":conflicts.count,"skippedLinks":skipped.count,
             "files":Array(newFiles.prefix(100)),"conflictExamples":Array(conflicts.prefix(30)),
             "reusedExamples":Array(reused.prefix(30)),"skippedExamples":Array(skipped.sorted().prefix(30))]
        }

        func commit() throws -> CopyReceipt {
            guard conflicts.isEmpty else {
                throw NotesIndexError("同名文件内容不同，未复制任何文件：" + conflicts.prefix(10).joined(separator:"、"))
            }
            var receipt = CopyReceipt(root:destination)
            do {
                for path in newFiles {
                    try Task.checkCancellation()
                    let input = try file(source,path)
                    guard try FileStamp(input) == inputs[path] else { throw NotesIndexError("源文件已变化：\(path)") }
                    let output = try target(path,create:true,directories:&receipt.directories)
                    // FileManager refuses an existing target, including one created after preflight.
                    try manager.copyItem(at:input,to:output)
                    receipt.created.append((output,try FileStamp(output)))
                    guard try file(source,path) == input, try file(destination,outputPath(path)) == output,
                          manager.contentsEqual(atPath:input.path,andPath:output.path) else {
                        throw NotesIndexError("复制校验失败：\(path)")
                    }
                }
                for (path,stamp) in inputs {
                    try Task.checkCancellation()
                    guard try FileStamp(file(source,path)) == stamp else { throw NotesIndexError("源文件已变化：\(path)") }
                    if let previous = existing[path], try FileStamp(file(destination,outputPath(path))) != previous {
                        throw NotesIndexError("复用文件已变化：\(path)")
                    }
                }
                return receipt
            } catch {
                try receipt.rollback()
                throw error
            }
        }
    }

    struct CopyReceipt {
        let root: URL
        var created = [(URL,FileStamp)]()
        var directories = [URL]()
        func rollback() throws {
            var failures = [String]()
            for (url,stamp) in created.reversed() {
                guard (try? WorkspaceFiles.relative(url,in:root)) != nil,
                      (try? FileStamp(url)) == stamp, unlink(url.path) == 0 else {
                    failures.append(url.lastPathComponent)
                    continue
                }
            }
            for dir in directories.reversed() where (try? WorkspaceFiles.relative(dir,in:root)) != nil { _ = rmdir(dir.path) }
            if !failures.isEmpty { throw NotesIndexError("部分副本已变化，未自动清理：" + failures.joined(separator:"、")) }
        }
    }

    static func planCopy(source: URL, destination: URL, args: [String:Any]) throws -> CopyPlan {
        let folder = args["destinationFolder"] as? String ?? ""
        guard let requested = args["paths"] as? [String], !requested.isEmpty, source != destination || !folder.isEmpty else {
            throw NotesIndexError("请指定文件清单及不同的目标位置。")
        }
        if !folder.isEmpty { _ = try WorkspaceFileRequest("workspace_read",["path":folder]) }
        let explicit = Set(requested)
        var plan = CopyPlan(source:source,destination:destination,folder:folder,explicit:explicit)
        var paths = explicit
        if args["includeAttachments"] as? Bool == true {
            let parser = DocumentInspector()
            var pending = Array(explicit)
            while let name = pending.popLast() {
                try Task.checkCancellation()
                plan.inputs[name] = try FileStamp(file(source,name))
                for link in try autoreleasepool(invoking: { try parser.links(root:source,path:name) }) {
                    guard link.status != "external", !paths.contains(link.path) else { continue }
                    let ext = (link.path as NSString).pathExtension.lowercased()
                    guard link.status == "ok", !DocumentInspector.markup.contains(ext),
                          !link.path.split(separator:"/").contains(where: { $0.hasPrefix(".") }) else {
                        plan.skipped.insert(name + " → " + (link.path.isEmpty ? link.status : link.path))
                        continue
                    }
                    paths.insert(link.path)
                    if ext == "css" { pending.append(link.path) }
                }
            }
        }
        var none = [URL]()
        for path in paths.sorted() {
            try Task.checkCancellation()
            let original = try file(source,path)
            let stamp = try FileStamp(original)
            if let seen = plan.inputs[path], seen != stamp { throw NotesIndexError("分析附件期间文件已变化，请重试。") }
            plan.inputs[path] = stamp
            let url = try plan.target(path,create:false,directories:&none)
            guard original.path != url.path else { throw NotesIndexError("来源与目标相同：\(path)") }
            if let attrs = try? manager.attributesOfItem(atPath:url.path) {
                if attrs[.type] as? FileAttributeType == .typeRegular, let previous = try? FileStamp(url),
                   previous.size == stamp.size, manager.contentsEqual(atPath:original.path,andPath:url.path) {
                    plan.existing[path] = previous
                    plan.reused.append(path)
                } else { plan.conflicts.append(path) }
            } else {
                plan.newFiles.append(path)
                plan.totalBytes += stamp.size
            }
        }
        return plan
    }
}
