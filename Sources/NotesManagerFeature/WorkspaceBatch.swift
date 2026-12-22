import CryptoKit
import Darwin
import Foundation

/// Disk-only operations on named, authorized workspace roots. No file contents are sent to the model.
enum WorkspaceBatch {
    static let manager = FileManager.default

    static func page(_ rows: [[String:Any]], offset: Int) -> [String:Any] {
        let entries = Array(rows.dropFirst(offset).prefix(100))
        var result: [String:Any] = ["entries":entries, "totalEntries":rows.count]
        if offset + entries.count < rows.count { result["nextOffset"] = offset + entries.count }
        return result
    }

    static func file(_ root: URL, _ path: String) throws -> URL {
        try WorkspaceFileRequest("workspace_read",["path":path]).resolve(root)
    }

    static func files(_ root: URL, recursive: Bool = true, filter: Set<String>? = nil) throws -> [String] {
        _ = try WorkspaceFileRequest("workspace_list",[:]).resolve(root)
        var pending = [root], paths = [String]()
        let keys: Set<URLResourceKey> = [.isDirectoryKey,.isRegularFileKey,.isSymbolicLinkKey]
        while let folder = pending.popLast() {
            try Task.checkCancellation()
            guard folder.resolvingSymlinksInPath().standardizedFileURL.path == folder.standardizedFileURL.path else { continue }
            for item in try manager.contentsOfDirectory(at:folder,includingPropertiesForKeys:Array(keys)) {
                guard item.lastPathComponent.lowercased() != ".mdai",
                      let flags = try? item.resourceValues(forKeys:keys), flags.isSymbolicLink != true else { continue }
                if flags.isDirectory == true {
                    if recursive { pending.append(item) }
                } else if flags.isRegularFile == true, filter?.contains(item.pathExtension.lowercased()) ?? true,
                          let path = try? WorkspaceFiles.relative(item,in:root) {
                    paths.append(path)
                }
            }
        }
        return paths.sorted()
    }

    // Recheck both identity and modification time so a concurrent save cannot silently
    // turn a comparison into a mixed digest, or a rollback into removal of someone's edit.
    struct FileStamp: Equatable {
        let device: UInt64
        let inode: UInt64
        let size: Int
        let modified: Date

        init(_ url: URL) throws {
            let attrs = try manager.attributesOfItem(atPath:url.path)
            guard attrs[.type] as? FileAttributeType == .typeRegular,
                  let device = attrs[.systemNumber] as? NSNumber, let inode = attrs[.systemFileNumber] as? NSNumber,
                  let size = attrs[.size] as? NSNumber, let modified = attrs[.modificationDate] as? Date else {
                throw NotesIndexError("无法确认文件状态，请重新读取。")
            }
            self.device = device.uint64Value
            self.inode = inode.uint64Value
            self.size = size.intValue
            self.modified = modified
        }
    }

    static func hash(_ url: URL) throws -> (String, Int) {
        let stamp = try FileStamp(url)
        let fd = open(url.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw NotesIndexError("文件无法读取或已被移动。") }
        let handle = FileHandle(fileDescriptor:fd,closeOnDealloc:true)
        defer { try? handle.close() }
        var info = stat()
        guard fstat(fd,&info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_ino == stamp.inode, UInt64(truncatingIfNeeded:info.st_dev) == stamp.device else {
            throw NotesIndexError("比对期间文件已被替换，请重试。")
        }
        var hasher = SHA256(), size = 0
        while let data = try handle.read(upToCount:1_048_576), !data.isEmpty {
            try Task.checkCancellation()
            hasher.update(data:data)
            size += data.count
        }
        guard size == stamp.size, try FileStamp(url) == stamp else {
            throw NotesIndexError("比对期间文件已变化，请重试。")
        }
        return (hasher.finalize().map { String(format:"%02x",$0) }.joined(),size)
    }

    static func compare(roots: [URL], args: [String:Any], offset: Int) throws -> [String:Any] {
        struct Item {
            let workspace: String, path: String, digest: String, size: Int
            var name: String { (path as NSString).lastPathComponent.lowercased() }
        }
        var items = [Item](), errors = [[String:String]]()
        let recursive = args["recursive"] as? Bool ?? true
        for (i,root) in roots.enumerated() {
            let key = WorkspaceGroup.key(root)
            let explicit = args[i == 0 ? "paths" : "otherPaths"] as? [String]
            let paths = try explicit.map { Set($0).sorted() } ?? files(root,recursive:recursive)
            for path in paths {
                try Task.checkCancellation()
                do {
                    let url = try file(root,path)
                    let (digest,size) = try hash(url)
                    items.append(Item(workspace:key,path:path,digest:digest,size:size))
                } catch {
                    if explicit != nil { throw error }
                    errors.append(["workspace":key,"path":path])
                }
            }
        }
        let byHash = Dictionary(grouping:items,by:\.digest)
        let byName = Dictionary(grouping:items,by:\.name)
        let conflicts = Set(byName.compactMap { name,group in Set(group.map(\.digest)).count > 1 ? name : nil })
        let mode = args["filter"] as? String ?? "all"
        if mode == "duplicates" { items.sort { $0.digest < $1.digest } }
        if mode == "conflicts" { items.sort { $0.name < $1.name } }
        var rows = [[String:Any]]()
        for item in items {
            let equivalent = byHash[item.digest] ?? []
            let conflict = conflicts.contains(item.name)
            if mode == "duplicates" && equivalent.count < 2 { continue }
            if mode == "conflicts" && !conflict { continue }
            if mode == "unique" && equivalent.count != 1 { continue }
            rows.append(["workspace":item.workspace,"path":item.path,"sha256":item.digest,"bytes":item.size,
                         "sameContentCount":equivalent.count,"sameNameDifferentContent":conflict])
        }
        var result = page(rows,offset:offset)
        result["scanned"] = items.count
        result["duplicateGroups"] = byHash.values.filter { $0.count > 1 }.count
        result["conflictingNames"] = conflicts.count
        result["skipped"] = errors.count
        result["skippedExamples"] = Array(errors.prefix(10))
        result["source"] = "disk"
        return result
    }

    static func references(root: URL, path: String, backlinks: Bool, filter: String, offset: Int) throws -> [String:Any] {
        let parser = DocumentInspector()
        let all = path.isEmpty
        let scan = all || backlinks || filter == "shared"
        var links = [DocumentInspector.Reference](), skipped = [String]()
        var referrers = [String:Set<String>]()
        let documents = scan ? try files(root,filter:DocumentInspector.supported) : []
        let ordered = all ? documents : [path] + documents.filter { $0 != path }
        for document in ordered {
            try Task.checkCancellation()
            do {
                let found = try autoreleasepool { try parser.links(root:root,path:document) }
                for ref in found {
                    if ref.status == "ok", ref.path != ref.source {
                        referrers[ref.path,default:[]].insert(ref.source)
                    }
                    if all || document == path || (backlinks && ref.status == "ok" && ref.path == path) {
                        links.append(ref)
                    }
                }
            } catch {
                if document == path { throw error }
                skipped.append(document)
            }
        }
        var rows = [[String:Any]](), incoming = 0, missing = 0, brokenAnchors = 0
        for ref in links {
            try Task.checkCancellation()
            var row = ref.row
            let back = !all && ref.source != path
            if back { incoming += 1 }
            row["direction"] = back ? "incoming" : "outgoing"
            let attachment = ref.kind == "resource" || (ref.status == "ok" &&
                !DocumentInspector.markup.contains((ref.path as NSString).pathExtension.lowercased()))
            let count = referrers[ref.path]?.count ?? 0
            if scan, ref.status == "ok" {
                row["referringDocuments"] = count
                row["shared"] = count > 1
            }
            var broken = ref.status == "missing"
            if broken { missing += 1 }
            if let fragment = ref.fragment, DocumentInspector.markup.contains((ref.path as NSString).pathExtension.lowercased()) {
                if !scan, parser.anchors[ref.path] == nil, !skipped.contains(ref.path) {
                    do { _ = try parser.links(root:root,path:ref.path) } catch { skipped.append(ref.path) }
                }
                if let ids = parser.anchors[ref.path], !ids.contains(fragment) {
                    row["status"] = "missing_anchor"
                    brokenAnchors += 1
                    broken = true
                }
            }
            if filter == "broken" && !broken { continue }
            if filter == "attachments" && !attachment { continue }
            if filter == "shared" && (count < 2 || ref.status != "ok") { continue }
            rows.append(row)
        }
        var result = page(rows,offset:offset)
        result["outgoing"] = links.count - incoming
        result["incoming"] = incoming
        result["missing"] = missing
        result["missingAnchors"] = brokenAnchors
        result["documentsScanned"] = parser.anchors.count
        result["skipped"] = skipped.count
        result["skippedExamples"] = Array(skipped.prefix(10))
        result["source"] = "disk"
        return result
    }
}

extension WorkspaceFileRequest {
    @MainActor func requestedRoot(_ group: WorkspaceGroup, key: String = "workspace") throws -> URL {
        let roots = group.members.compactMap(\.workspace)
        if args[key] == nil, key == "workspace", roots.count == 1 { return roots[0] }
        guard let name = args[key] as? String, let root = roots.first(where: { WorkspaceGroup.key($0) == name }) else {
            throw NotesPluginPanelError("请使用本轮已添加的工作目录标识指定 \(key)。")
        }
        return root
    }

    @MainActor func batchRequest(group: WorkspaceGroup, generation: String) async throws -> [String:Any] {
        switch action {
        case .compare:
            let all = group.members.compactMap(\.workspace)
            let acrossAll = args["workspace"] == nil && all.count > 1
            guard !acrossAll || (args["paths"] == nil && args["otherWorkspace"] == nil),
                  args["otherPaths"] == nil || args["otherWorkspace"] != nil,
                  ["paths", "otherPaths"].allSatisfy({ args[$0] == nil || args[$0] is [String] }),
                  ["all","duplicates","unique","conflicts"].contains(args["filter"] as? String ?? "all") else {
                throw NotesPluginPanelError("指定文件清单时请同时指定对应的 workspace 或 otherWorkspace。")
            }
            var selected = acrossAll ? all : [try requestedRoot(group)]
            if args["otherWorkspace"] != nil {
                let other = try requestedRoot(group,key:"otherWorkspace")
                guard !selected.contains(other) else { throw NotesPluginPanelError("同目录比对请将文件放在同一个 paths 清单。") }
                selected.append(other)
            }
            return try await Task.detached(priority:.userInitiated) { [selected] in
                try WorkspaceBatch.compare(roots:selected,args:args,offset:offset)
            }.value
        case .links:
            let root = try requestedRoot(group)
            var reply = try await Task.detached(priority:.userInitiated) {
                try WorkspaceBatch.references(root:root,path:path,backlinks:args["backlinks"] as? Bool ?? true,
                                              filter:args["filter"] as? String ?? "all", offset:offset)
            }.value
            reply["workspace"] = WorkspaceGroup.key(root)
            reply["path"] = path
            return reply
        case .copy:
            let source = try requestedRoot(group)
            let destination = try requestedRoot(group,key:"destinationWorkspace")
            let plan = try await Task.detached(priority:.userInitiated) {
                try WorkspaceBatch.planCopy(source:source,destination:destination,args:args)
            }.value
            guard group.generation == generation,
                  let target = group.members.first(where: { $0.workspace == destination }) else { throw CancellationError() }
            try Task.checkCancellation()
            if args["dryRun"] as? Bool == true { return plan.summary(dryRun:true) }
            let receipt = try await Task.detached(priority:.userInitiated) { try plan.commit() }.value
            guard group.generation == generation else {
                try await Task.detached { try receipt.rollback() }.value
                throw CancellationError()
            }
            if !receipt.created.isEmpty {
                await target.finishPendingChanges()
                await target.openWorkspace(destination)
            }
            return plan.summary(dryRun:false)
        default: throw NotesPluginPanelError("不支持该批量操作。")
        }
    }
}
