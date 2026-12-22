import Foundation
import WebKit

extension NotesContentController {
    private static let markdownForLocation = #"""
        const ctx = window.ctx;
        const state = ctx?.store.state;
        const doc = state?.currentFile;
        if (!doc?.status || doc.absolutePath !== path || !ctx.doc.isMarkdownFile(doc) ||
            !ctx.editor.isDefault()) return null;
        const editor = ctx.editor.getEditor();
        const model = editor?.getModel();
        if (!model || model.isDisposed() || model.uri.toString() !== ctx.doc.toUri(doc)) return null;
        const content = model.getValue().replace(/\r\n?/g, '\n');
        """#

    func markdownSource(for file: URL) async throws -> String {
        guard let view = webView, document?.file == file,
              let text = try await view.callAsyncJavaScript(Self.markdownForLocation + "\nreturn content;",
                arguments:["path":file.path],in:nil,contentWorld:.page) as? String,
              webView === view, document?.file == file else { throw CancellationError() }
        return text
    }

    static let markdownLocateScript = markdownForLocation + "\n" + """
            if (!state.showEditor || state.inComposition || content !== expected || from < 0 || to <= from || to > content.length) return false;
            const monaco = ctx.editor.getMonaco();
            """ + "\n" + pluginSelectionState + "\n" + #"""
            const position = offset => model.getPositionAt(offset + (model.getEOL().length - 1) *
                (content.slice(0,offset).match(/\n/g)?.length ?? 0));
            const a = position(from), b = position(to);
            const target = new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column);
            const tracker = window.__pmasterPluginSelection ??= trackPreviewSelection();
            tracker.locate(target, select);
            return true;
            """#

    func locateMarkdown(file: URL, expected: String, range: Range<Int>, select: Bool) async throws -> Bool {
        guard let view = webView, document?.file == file else { throw CancellationError() }
        let result = try await view.callAsyncJavaScript(Self.markdownLocateScript, arguments:[
                             "path":file.path,"expected":expected,"from":range.lowerBound,
                             "to":range.upperBound,"select":select],in:nil,contentWorld:.page)
        return result as? Bool == true && webView === view && document?.file == file
    }
}
