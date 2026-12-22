import Foundation

public struct DocumentSnapshot {
    public let file: URL
    public let text: String
    public let selection: String?
    public let selectionSource: String?
    public let previewUnmapped: Bool
    public let editableSelection: Bool
    public let selectionFrom: Int?
    public let selectionTo: Int?
    public let selectionRevision: String?
    public let canEditDocument: Bool
    public let documentRevision: String?
    public let canEditCursor: Bool
    public let cursorRevision: String?
    public let cursor: [String: Int]?

}

extension DocumentSnapshot {
    init?(file: URL, result: [String: Any]) {
        guard let text = result["text"] as? String else { return nil }
        self.init(file: file, text: text, selection: result["selection"] as? String,
                  selectionSource: result["selectionSource"] as? String,
                  previewUnmapped: result["previewUnmapped"] as? Bool == true,
                  editableSelection: result["editableSelection"] as? Bool == true,
                  selectionFrom: result["selectionFrom"] as? Int, selectionTo: result["selectionTo"] as? Int,
                  selectionRevision: result["selectionRevision"] as? String,
                  canEditDocument: result["canEditDocument"] as? Bool == true,
                  documentRevision: result["documentRevision"] as? String,
                  canEditCursor: result["canEditCursor"] as? Bool == true,
                  cursorRevision: result["cursorRevision"] as? String,
                  cursor: result["cursor"] as? [String: Int])
    }
}
