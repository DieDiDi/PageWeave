import CryptoKit
import Darwin
import Foundation

/// The extra byte lets the UTF-8 decoder detect a split code point at the end of a page.
struct WorkspaceReadPage: Sendable {
    static let limit = 120_000
    let size: Int
    let version: String
    let window: Data

    static func range(size: Int, offset: Int, metadataOnly: Bool) throws -> Range<Int> {
        if metadataOnly { return 0..<0 }
        guard offset >= 0, offset <= size else { throw NotesPluginPanelError("读取起点超过文件长度。") }
        return offset..<(offset + min(size - offset, limit + 1))
    }

    static func hasher(path: String, namespace: String?) -> SHA256 {
        var hash = SHA256()
        if let namespace { hash.update(data: Data((namespace + "/" + path + "\u{0}").utf8)) }
        return hash
    }
}

/// Only saves small version strings, never file data or open descriptors.
/// Writes always hash their current input independently of this read cache.
actor WorkspacePagedReader {
    static let shared = WorkspacePagedReader()

    private struct Stamp: Equatable {
        let device: dev_t
        let inode: ino_t
        let size: Int
        let modified, modifiedNS, changed, changedNS: Int

        init(_ fd: Int32) throws {
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size >= 0 else {
                throw NotesPluginPanelError("只可读取普通文件。")
            }
            device = info.st_dev
            inode = info.st_ino
            size = Int(info.st_size)
            modified = info.st_mtimespec.tv_sec
            modifiedNS = info.st_mtimespec.tv_nsec
            changed = info.st_ctimespec.tv_sec
            changedNS = info.st_ctimespec.tv_nsec
        }
    }

    private struct Key: Equatable {
        let stamp: Stamp
        let path: String
        let namespace: String?
    }
    private var recent: [(key: Key, version: String)] = []

    func read(file: URL, path: String, namespace: String?, offset: Int, metadataOnly: Bool) throws -> WorkspaceReadPage {
        try Task.checkCancellation()
        let fd = open(file.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw NotesPluginPanelError("文件无法读取或已被移动。") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        let stamp = try Stamp(fd)
        let key = Key(stamp: stamp, path: path, namespace: namespace)
        let range = try WorkspaceReadPage.range(size: stamp.size, offset: offset, metadataOnly: metadataOnly)
        // Re-read from scratch on the first page or an explicit version check.
        let cached = offset > 0 && !metadataOnly ? recent.last(where: { $0.key == key })?.version : nil
        var hash = WorkspaceReadPage.hasher(path: path, namespace: namespace)
        var window = Data()
        var position = cached == nil ? 0 : range.lowerBound
        let end = cached == nil ? stamp.size : range.upperBound
        if position > 0 { try handle.seek(toOffset: UInt64(position)) }
        while position < end {
            try Task.checkCancellation()
            guard let block = try handle.read(upToCount: min(end - position, 1_048_576)), !block.isEmpty else {
                throw NotesPluginPanelError("读取期间文件已变化，请重新读取。")
            }
            if cached == nil { hash.update(data: block) }
            let next = position + block.count
            let overlap = range.clamped(to: position..<next)
            if !overlap.isEmpty {
                window.append(block[(overlap.lowerBound - position)..<(overlap.upperBound - position)])
            }
            position = next
        }
        // Detect both in-place edits and an atomic replacement of this path.
        var current = stat()
        guard try Stamp(fd) == stamp, lstat(file.path, &current) == 0,
              current.st_dev == stamp.device, current.st_ino == stamp.inode else {
            throw NotesPluginPanelError("读取期间文件已变化，请重新读取。")
        }
        let version = cached ?? hash.finalize().description
        if stamp.size > WorkspaceReadPage.limit {
            recent.removeAll { $0.key == key }
            if recent.count >= 128 { recent.removeFirst() }
            recent.append((key, version))
        }
        return WorkspaceReadPage(size: stamp.size, version: version, window: window)
    }
}
