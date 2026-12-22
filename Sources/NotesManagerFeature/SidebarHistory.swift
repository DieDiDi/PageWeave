import Foundation

/// The triggers only exist on the connection used by this library and only log an Agent mutation.
/// History and edits participate in the same SQLite transaction. File contents are never journalled.
enum SidebarHistory {
    private static let columns = [
        "categories": ["id", "parent", "name", "name_key", "icon", "color", "position", "created", "updated"],
        "files": ["id", "path", "category"], "shortcuts": ["id", "path", "category"]
    ]

    private static func row(_ names: [String], prefix: String = "") -> String {
        let values = names.map { name in
            ["created","updated"].contains(name) ? "printf('%!.26g',\(prefix)\(name))" : prefix + name
        }
        return "json_array(" + values.joined(separator: ",") + ")"
    }

    static func start(_ db: NotesConnection, key: String, turn: UUID, operation: String, registry: URL) throws {
        // A local manifest of opaque workspace keys prevents a partial undo after a folder is
        // disconnected. The temp trigger and the sidebar updates commit in the same transaction.
        if try !db.query("PRAGMA database_list").contains(where: { $0[1] == "turn_registry" }) {
            try FileManager.default.createDirectory(at:registry.deletingLastPathComponent(),withIntermediateDirectories:true)
            try db.query("ATTACH DATABASE ? AS turn_registry",[registry.path])
        }
        try db.query("""
            CREATE TABLE IF NOT EXISTS turn_registry.pageweave_turn_roots(
                turn TEXT NOT NULL, workspace TEXT NOT NULL, PRIMARY KEY(turn,workspace)) WITHOUT ROWID
            """)
        try db.query("""
            CREATE TABLE IF NOT EXISTS agent_changes(
                seq INTEGER PRIMARY KEY, root TEXT NOT NULL, turn TEXT NOT NULL, stamp REAL NOT NULL,
                command TEXT NOT NULL, operation TEXT NOT NULL, kind TEXT NOT NULL, item TEXT NOT NULL,
                prior TEXT, subsequent TEXT, undone INTEGER NOT NULL DEFAULT 0)
            """)
        try db.query("CREATE INDEX IF NOT EXISTS agent_turns ON agent_changes(root,turn,seq)")
        try db.query("""
            CREATE TEMP TRIGGER IF NOT EXISTS agent_participants AFTER INSERT ON main.agent_changes
            BEGIN
              INSERT INTO pageweave_turn_roots(turn,workspace) VALUES(new.turn,new.root) ON CONFLICT DO NOTHING;
            END
            """)
        try db.query("CREATE TEMP TABLE IF NOT EXISTS agent_context(root,turn,stamp,command,operation)")
        try db.query("DELETE FROM temp.agent_context")
        guard try db.query("SELECT 1 FROM agent_changes WHERE root=? AND turn=? AND undone=1 LIMIT 1",
                           [key,turn.uuidString]).isEmpty else { throw NotesIndexError("该轮整理已撤销，请重新发起操作。") }
        for (table, names) in columns {
            for event in ["INSERT","UPDATE","DELETE"] {
                let prior = event == "INSERT" ? "NULL" : row(names, prefix:"old.")
                let next = event == "DELETE" ? "NULL" : row(names, prefix:"new.")
                let item = event == "DELETE" ? "old.id" : "new.id"
                try db.query("""
                    CREATE TEMP TRIGGER IF NOT EXISTS agent_\(table)_\(event) AFTER \(event) ON main.\(table)
                    WHEN EXISTS(SELECT 1 FROM agent_context) AND \(prior) IS NOT \(next)
                    BEGIN
                      INSERT INTO agent_changes(root,turn,stamp,command,operation,kind,item,prior,subsequent)
                      SELECT root,turn,stamp,command,operation,'\(table)',\(item),\(prior),\(next) FROM agent_context;
                    END
                    """)
            }
        }
        try db.query("INSERT INTO temp.agent_context VALUES(?,?,?,?,?)",
            [key, turn.uuidString, String(Date().timeIntervalSince1970), UUID().uuidString, operation])
    }

    struct Turn {
        let id: UUID
        var stamp: Double
        var workspaces: [String] = []
        var operations: [String: Int] = [:]
        var undone = true
        var missingWorkspaces = 0
        var summary: [String: Any] {
            ["turnID":id.uuidString, "time":ISO8601DateFormatter().string(from:Date(timeIntervalSince1970:stamp)),
             "workspaces":workspaces, "operations":operations, "undone":undone,
             "missingWorkspaces":missingWorkspaces,"canUndo":!undone && missingWorkspaces == 0]
        }
    }

    static func indexURL(_ root: URL) throws -> URL {
        let url = root.appendingPathComponent(".mdai/library.sqlite")
        guard url.resolvingSymlinksInPath().standardizedFileURL.path == url.path,
              try FileManager.default.attributesOfItem(atPath:url.path)[.type] as? FileAttributeType == .typeRegular else {
            throw NotesIndexError("工作目录已变化，请刷新后重试。")
        }
        return url
    }

    static func list(_ roots: [URL], registry: URL) throws -> [Turn] {
        var all: [UUID:Turn] = [:]
        for root in roots {
            let db = try NotesConnection(indexURL(root))
            guard try !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_changes'").isEmpty else { continue }
            let key = WorkspaceGroup.key(root)
            for r in try db.query("""
                SELECT turn,MAX(stamp),operation,COUNT(DISTINCT command),MIN(undone)
                FROM agent_changes WHERE root=? GROUP BY turn,operation ORDER BY MAX(stamp) DESC
                """,[key]) {
                guard let id = UUID(uuidString:r[0] ?? ""), let stamp = Double(r[1] ?? ""), let name = r[2] else { continue }
                var entry = all[id] ?? Turn(id:id,stamp:stamp)
                entry.stamp = max(entry.stamp,stamp)
                if !entry.workspaces.contains(key) { entry.workspaces.append(key) }
                entry.operations[name, default:0] += Int(r[3] ?? "") ?? 0
                entry.undone = entry.undone && r[4] == "1"
                all[id] = entry
            }
        }
        if !all.isEmpty, FileManager.default.fileExists(atPath:registry.path) {
            let db = try NotesConnection(registry)
            for row in try db.query("SELECT turn,workspace FROM pageweave_turn_roots") {
                guard let id = UUID(uuidString:row[0] ?? ""), let key = row[1],
                      let turn = all[id], !turn.workspaces.contains(key) else { continue }
                all[id]?.missingWorkspaces += 1
            }
        }
        return all.values.sorted { $0.stamp > $1.stamp }
    }

    /// For an explicit turn, show the before/after sidebar state. External shortcuts never
    /// expose their absolute paths and no file contents are read for this preview.
    static func details(_ turn: Turn, roots: [URL], offset: Int) throws -> [String:Any] {
        func item(_ json: String?, kind: String) throws -> [String:Any]? {
            guard let json, let values = try JSONSerialization.jsonObject(with:Data(json.utf8)) as? [Any],
                  values.count == columns[kind]?.count, let id = values.first as? String else { return nil }
            if kind == "categories" {
                return ["categoryID":id,"parentID":values[1] as? String ?? "root","name":values[2],
                        "icon":values[4],"colorHex":values[5],"position":values[6]]
            }
            let name = (values[1] as? NSString)?.lastPathComponent ?? ""
            return ["itemID":id,"name":name,"categoryID":values[2] as? String ?? "root"]
        }
        var entries = [(stamp:Double,row:[String:Any])]()
        for root in roots {
            let key = WorkspaceGroup.key(root)
            guard turn.workspaces.contains(key) else { continue }
            let db = try NotesConnection(indexURL(root))
            let rows = try db.query("""
                SELECT stamp,operation,kind,prior,subsequent FROM agent_changes
                WHERE root=? AND turn=? ORDER BY seq
                """,[key,turn.id.uuidString])
            for row in rows {
                guard let stamp = Double(row[0] ?? ""), let op = row[1], let kind = row[2] else { continue }
                var detail: [String:Any] = ["workspace":key,"operation":op,"kind":kind]
                detail["before"] = try item(row[3],kind:kind)
                detail["after"] = try item(row[4],kind:kind)
                entries.append((stamp,detail))
            }
        }
        var response = WorkspaceBatch.page(entries.sorted { $0.stamp < $1.stamp }.map(\.row),offset:offset)
        response["turn"] = turn.summary
        return response
    }

    /// Restore only touched rows, in reverse order. A conflict in any root rolls back the complete turn.
    static func undo(_ turn: Turn, roots: [URL]) throws {
        guard let first = roots.first, roots.count == turn.workspaces.count else { throw NotesIndexError("工作目录列表已变化。") }
        let db = try NotesConnection(indexURL(first))
        try db.query("PRAGMA trusted_schema=OFF")
        var schemas = ["main"]
        for (i, root) in roots.dropFirst().enumerated() {
            let alias = "peer\(i)"
            try db.query("ATTACH DATABASE ? AS \(alias)", [try indexURL(root).path])
            schemas.append(alias)
        }
        try db.transaction {
            let conflict = NotesIndexError("相关分类或文件已被再次调整，无法安全撤销。已保留当前状态。")
            for (prefix, root) in zip(schemas,roots) {
                let scope = [WorkspaceGroup.key(root),turn.id.uuidString]
                let records = try db.query("""
                    SELECT kind,item,prior,subsequent FROM \(prefix).agent_changes
                    WHERE root=? AND turn=? AND undone=0 ORDER BY seq DESC
                    """,scope)
                guard !records.isEmpty else { throw conflict }
                for r in records {
                    guard let kind = r[0], let names = columns[kind], let id = r[1] else { throw conflict }
                    let table = prefix + "." + kind
                    let current = try db.query("SELECT \(row(names)) FROM \(table) WHERE id=?", [id]).first?[0]
                    guard current == r[3] else { throw conflict }
                    guard let before = r[2] else {
                        guard kind != "files" else { throw conflict }
                        if kind == "categories" {
                            for (t, fk) in [("files","category"),("shortcuts","category"),("categories","parent")] {
                                if try !db.query("SELECT 1 FROM \(prefix).\(t) WHERE \(fk)=? LIMIT 1",[id]).isEmpty {
                                    throw conflict
                                }
                            }
                        }
                        try db.query("DELETE FROM \(table) WHERE id=?", [id])
                        continue
                    }
                    guard let fields = try JSONSerialization.jsonObject(with:Data(before.utf8)) as? [Any],
                          fields.count == names.count, fields.first as? String == id else { throw conflict }
                    let values: [String?] = fields.map { $0 is NSNull ? nil : String(describing:$0) }
                    if kind == "categories" {
                        if try !db.query("SELECT 1 FROM \(table) WHERE parent IS ? AND name_key=? AND id<>?",
                                         [values[1],values[3],id]).isEmpty { throw conflict }
                    }
                    if current == nil {
                        guard kind != "files" else { throw conflict }
                        let params = names.map { _ in "?" }.joined(separator:",")
                        try db.query("INSERT INTO \(table)(\(names.joined(separator:","))) VALUES(\(params))",values)
                    } else {
                        // File operations (including path changes) are outside sidebar undo.
                        guard try kind == "categories" || values[1] == (db.query("SELECT path FROM \(table) WHERE id=?",[id])).first?[0] else {
                            throw conflict
                        }
                        let assignments = names.dropFirst().map { $0 + "=?" }.joined(separator:",")
                        try db.query("UPDATE \(table) SET \(assignments) WHERE id=?", Array(values.dropFirst()) + [id])
                    }
                }
                // A later manual move of an untouched ancestor can make a formerly valid
                // parent into a descendant. Foreign keys alone do not reject a cycle.
                guard try db.query("""
                    WITH RECURSIVE reachable(id) AS (
                        SELECT id FROM \(prefix).categories WHERE parent IS NULL
                        UNION ALL SELECT c.id FROM \(prefix).categories c JOIN reachable r ON c.parent=r.id
                    )
                    SELECT 1 FROM \(prefix).categories WHERE id NOT IN (SELECT id FROM reachable) LIMIT 1
                    """).isEmpty else { throw conflict }
                try db.query("UPDATE \(prefix).agent_changes SET undone=1 WHERE root=? AND turn=?",scope)
            }
        }
    }
}

extension WorkspaceGroup {
    func sidebarHistory(generation id: String) async throws -> [SidebarHistory.Turn] {
        for member in members { await member.finishPendingChanges() }
        guard id == generation else { throw NotesIndexError("工作目录列表已变化。") }
        let roots = members.compactMap(\.workspace)
        let registry = sidebarTurnRegistry
        let result = try await Task.detached { try SidebarHistory.list(roots,registry:registry) }.value
        guard id == generation else { throw NotesIndexError("工作目录列表已变化。") }
        return result
    }

    func undoSidebar(turn: UUID?, generation id: String) async throws -> [String:Any] {
        let turns = try await sidebarHistory(generation:id)
        guard let selected = turns.first(where: { !$0.undone && (turn == nil || $0.id == turn) }) else {
            throw NotesIndexError("没有可撤销的 AI 分类整理记录。")
        }
        guard selected.missingWorkspaces == 0 else {
            throw NotesIndexError("该轮还涉及 \(selected.missingWorkspaces) 个未连接的工作目录。请重新添加后再整轮撤销。")
        }
        let roots = members.compactMap(\.workspace).filter { selected.workspaces.contains(WorkspaceGroup.key($0)) }
        try await Task.detached { try SidebarHistory.undo(selected,roots:roots) }.value
        for member in members {
            if let root = member.workspace, roots.contains(root) { await member.openWorkspace(root) }
        }
        return ["undone":true, "turnID":selected.id.uuidString, "workspaces":selected.workspaces]
    }
}
