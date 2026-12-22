import AppKit
import CryptoKit
import Testing
@testable import NotesContentFeature
@testable import NotesManagerFeature

struct WorkspacePagedReadTests {
    @Test @MainActor func byteOffsetsRespectUTF8AndBinaryPages() async throws {
        _ = NSApplication.shared
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString, isDirectory: true)
        let root = dir.appendingPathComponent("notes", isDirectory: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }
        let path = "分页.txt"
        let text = String(repeating: "a", count: 119_999) + "😀" + String(repeating: "正文", count: 180_000)
        let source = Data(text.utf8)
        try source.write(to: root.appendingPathComponent(path))
        let library = NotesLibrary(fileURL: dir.appendingPathComponent("legacy.json"))
        await library.openWorkspace(root)
        let editor = PageWorkspace(editorURL: dir.appendingPathComponent("fixture.html"))
        @MainActor func page(_ offset: Int, _ encoding: String = "utf8", metadata: Bool = false) async throws -> [String: Any] {
            try await WorkspaceFileRequest("workspace_read", ["path": path, "offset": offset, "encoding": encoding,
                                                             "metadataOnly": metadata])
                .perform(id: library.workspaceID, library: library, editor: editor)
        }

        var result = "", offset = 0
        let digest = SHA256.hash(data: source).description
        repeat {
            let item = try await page(offset)
            #expect(item["version"] as? String == digest)
            #expect(item["bytes"] as? Int == source.count)
            result += try #require(item["content"] as? String)
            guard let next = item["nextOffset"] as? Int else { break }
            if offset == 0 { #expect(next == 119_999) }
            try #require(next > offset && next <= offset + 120_000)
            offset = next
        } while true
        #expect(result == text)
        let raw = try await page(1_040_000, "base64")
        #expect(raw["content"] as? String == source[1_040_000..<1_160_000].base64EncodedString())
        #expect(raw["nextOffset"] as? Int == 1_160_000)
        let eof = try await page(source.count)
        #expect(eof["content"] as? String == "" && eof["nextOffset"] == nil)
        let info = try await page(0, metadata: true)
        #expect(info["content"] == nil && info["version"] as? String == digest)
        await #expect(throws: (any Error).self) { _ = try await page(120_000) }
        await #expect(throws: (any Error).self) { _ = try await page(Int.max) }
        await library.openWorkspace(nil)
    }

    @Test func sameSizedEditsAndReplacementsInvalidateVersion() async throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: dir) }
        let url = dir.appendingPathComponent("a.bin")
        var data = Data(repeating: 5, count: 1_500_000)
        try data.write(to: url)
        let reader = WorkspacePagedReader()
        func load(_ offset: Int, _ namespace: String = "ws-A") async throws -> WorkspaceReadPage {
            try await reader.read(file: url, path: "a.bin", namespace: namespace, offset: offset, metadataOnly: false)
        }
        let first = try await load(0)
        let expected = SHA256.hash(data: Data("ws-A/a.bin\u{0}".utf8) + data).description
        #expect(first.version == expected)
        let second = try await load(120_000)
        #expect(second.version == expected && second.window.count == 120_001)
        let other = try await load(120_000, "ws-B")
        #expect(other.version != expected)

        let handle = try FileHandle(forWritingTo: url)
        try handle.write(contentsOf: Data([9]))
        try handle.close()
        data[0] = 9
        let changed = try await load(120_000)
        #expect(changed.version == SHA256.hash(data: Data("ws-A/a.bin\u{0}".utf8) + data).description)
        data[120_000] = 7
        try data.write(to: url, options: .atomic)
        let replaced = try await load(120_000)
        #expect(replaced.version != changed.version && replaced.window.first == 7)
        try fm.moveItem(at: url, to: dir.appendingPathComponent("b.bin"))
        try fm.createSymbolicLink(atPath: url.path, withDestinationPath: "b.bin")
        await #expect(throws: (any Error).self) { _ = try await load(120_000) }
    }
}
