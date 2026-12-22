import AppKit
import WebKit

private struct PageError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

// This scheme can only serve static media below the directory of this document.
@MainActor private final class LocalAssets: NSObject, WKURLSchemeHandler {
    let root: URL
    init(_ root: URL) { self.root = root.resolvingSymlinksInPath().standardizedFileURL }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let types = ["css":"text/css", "png":"image/png", "jpg":"image/jpeg", "jpeg":"image/jpeg",
                     "gif":"image/gif", "svg":"image/svg+xml", "webp":"image/webp", "avif":"image/avif",
                     "woff2":"font/woff2", "woff":"font/woff", "ttf":"font/ttf", "ico":"image/x-icon"]
        do {
            guard let url = task.request.url, url.host == "assets", let type = types[url.pathExtension.lowercased()] else {
                throw URLError(.unsupportedURL)
            }
            let file = root.appendingPathComponent(url.path).standardizedFileURL.resolvingSymlinksInPath()
            guard file.path.hasPrefix(root.path + "/"),
                  try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
                throw URLError(.noPermissionsToReadFile)
            }
            let bytes = try Data(contentsOf: file, options: .mappedIfSafe)
            task.didReceive(URLResponse(url: url, mimeType: type, expectedContentLength: bytes.count, textEncodingName: nil))
            task.didReceive(bytes)
            task.didFinish()
        } catch { task.didFailWithError(error) }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

@MainActor private final class ChangeRelay: NSObject, WKScriptMessageHandler {
    weak var document: HTMLDocument?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let dirty = message.body as? Bool else { return }
        document?.changed(dirty)
    }
}

@MainActor public final class HTMLDocument: NSObject, WKNavigationDelegate {
    public let file: URL
    public let webView: WKWebView
    public private(set) var dirty = false
    public private(set) var sourceMode = false
    public private(set) var split = false
    public var onChange: (() -> Void)?
    private var original: Data
    private let bom: Bool
    private let eol: String
    private var baseline: String
    private var captures: [UUID?: (token: String, scope: String, revision: String, pinned: Bool)] = [:]

    public nonisolated static func supports(_ file: URL) -> Bool {
        ["html", "htm"].contains(file.pathExtension.lowercased())
    }

    public init(file: URL, editorURL: URL? = Bundle.main.url(forResource: "editor", withExtension: "html",
                                                            subdirectory: "HTMLEditor")) async throws {
        guard let editorURL else { throw PageError("未找到 HTML 编辑器资源。") }
        let shell = try String(contentsOf: editorURL, encoding: .utf8)
        self.file = file
        let data = try Data(contentsOf: file)
        original = data
        bom = data.starts(with: [0xef, 0xbb, 0xbf])
        guard let text = String(data: data.dropFirst(bom ? 3 : 0), encoding: .utf8), !text.utf8.contains(0) else {
            throw PageError("HTML 需要使用 UTF-8 编码，原文件未修改。")
        }
        eol = text.contains("\r\n") ? "\r\n" : (text.contains("\r") ? "\r" : "\n")
        baseline = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.setURLSchemeHandler(LocalAssets(file.deletingLastPathComponent()), forURLScheme: "pageweave")
        let relay = ChangeRelay()
        config.userContentController.add(relay, name: "htmlChange")
        webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 900, height: 640), configuration: config)
        super.init()
        relay.document = self
        webView.navigationDelegate = self
        webView.loadHTMLString(shell, baseURL: nil)
        let deadline = Date().addingTimeInterval(12)
        while (try? await webView.evaluateJavaScript("!!window.htmlEditor")) as? Bool != true {
            if Date() > deadline { throw PageError("HTML 编辑器启动超时。") }
            try await Task.sleep(for: .milliseconds(50))
        }
        _ = try await run("htmlEditor.open(text, 'preview', writable, id); return true;",
                          ["text": baseline, "writable": FileManager.default.isWritableFile(atPath: file.path),
                           "id": UUID().uuidString])
    }

    public func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allowed = ["about:blank", "about:srcdoc"].contains(action.request.url?.absoluteString ?? "")
        decisionHandler(allowed ? .allow : .cancel)
    }

    fileprivate func changed(_ dirty: Bool) {
        self.dirty = dirty
        onChange?()
    }

    private func run(_ js: String, _ args: [String: Any] = [:]) async throws -> Any? {
        try await webView.callAsyncJavaScript(js, arguments: args, in: nil, contentWorld: .page)
    }

    public func layout(source: Bool, split: Bool) async throws {
        _ = try await run("htmlEditor.layout(mode); return true;", ["mode": split ? "split" : source ? "source" : "preview"])
        self.sourceMode = source
        self.split = split
        onChange?()
    }

    public func source() async throws -> String {
        guard let text = try await run("return htmlEditor.source();") as? String else { throw PageError("无法读取网页源码。") }
        return text
    }

    public func locate(expected: String, range: Range<Int>, select: Bool) async throws -> Bool {
        try await run("return htmlEditor.locate(expected, from, to, select);",
                      ["expected":expected, "from":range.lowerBound, "to":range.upperBound, "select":select]) as? Bool == true
    }

    public func save() async throws {
        let text = try await source()
        guard !text.utf8.elementsEqual(baseline.utf8) else { return }
        try checkDisk()
        var bytes = bom ? Data([0xef, 0xbb, 0xbf]) : Data()
        bytes.append(contentsOf: text.replacingOccurrences(of: "\n", with: eol).utf8)
        try bytes.write(to: file, options: .atomic)
        original = bytes
        baseline = text
        _ = try await run("htmlEditor.markSaved(text); return true;", ["text": text])
    }

    public var matchesDisk: Bool { (try? Data(contentsOf: file)) == original }

    private func checkDisk() throws {
        guard FileManager.default.isWritableFile(atPath: file.path), matchesDisk else {
            throw PageError("磁盘上的 HTML 已变化或不可写。请先复制未保存的源码，再选择「从磁盘重新载入」。")
        }
    }

    public func snapshot() async throws -> [String: Any]? {
        try await run("return JSON.parse(JSON.stringify(htmlEditor.snapshot()));") as? [String: Any]
    }

    public func invalidate(_ owner: UUID?) {
        if let edit = captures.removeValue(forKey: owner), edit.pinned { release(edit.token) }
    }
    private func release(_ token: String) {
        webView.callAsyncJavaScript("htmlEditor.release(turn);", arguments: ["turn": token], in: nil,
                                    in: .page, completionHandler: nil)
    }
    public func invalidateAll(keepingTurns: Bool = false) {
        for (owner, edit) in captures where !keepingTurns || !edit.pinned { invalidate(owner) }
    }

    public func capture(scope: String, owner: UUID?, pinned: Bool = false) async throws -> [String: Any] {
        invalidate(owner)
        let token = UUID().uuidString
        captures[owner] = (token, scope, "", pinned)
        defer {
            if let capture = captures[owner], capture.token == token, capture.revision.isEmpty { invalidate(owner) }
        }
        guard var result = try await run("return htmlEditor.target(scope, turn);",
                                         ["scope": scope, "turn": pinned ? token : ""]) as? [String: Any],
              let revision = result["revision"] as? String, !revision.isEmpty, captures[owner]?.token == token else {
            throw PageError("无法定位 HTML 编辑范围，请在源码中重新选择。")
        }
        captures[owner] = (token, scope, revision, pinned)
        result["token"] = token
        return result
    }

    public func replace(owner: UUID?, token: String, text: String, edit patch: (old: String, new: String)? = nil) async throws {
        guard let edit = captures[owner], edit.token == token else { throw PageError("HTML 编辑授权已过期。") }
        captures[owner] = nil
        defer { if edit.pinned { release(token) } }
        try checkDisk()
        guard try await run("return htmlEditor.replace(scope, revision, text, turn, patch);",
                            ["scope":edit.scope, "revision":edit.revision, "text":text, "turn":edit.pinned ? token : "",
                             "patch":patch.map { ["old":$0.old, "new":$0.new] } ?? [:]]) as? Bool == true else {
            throw PageError("HTML 原编辑范围已变化或暂时不可写，请核对后重发。")
        }
    }
}
