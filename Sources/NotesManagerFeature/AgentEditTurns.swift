import Foundation
import NotesContentFeature

/// Tokens are opaque and single-use. Only the bundled Agent can create a turn
/// independent of the live editor selection. Scripts use their panel's owner.
@MainActor final class AgentEditTurns {
    private var entries = [String: (owner: UUID, generation: String)]()

    func capture(_ scope: NotesContentController.PluginEditScope, editor: PageWorkspace,
                 group: WorkspaceGroup) async throws -> NotesContentController.PluginEditTarget {
        guard scope != .script else { throw NotesPluginPanelError("请明确指定 AI 编辑范围。") }
        guard entries.count < 64 else { throw NotesPluginPanelError("已有 64 个编辑范围等待处理，请等待部分任务完成。") }
        let owner = UUID(), generation = group.generation
        let target = try await editor.captureScriptSelection(scope: scope, owner: owner, keepForTurn: true)
        guard generation == group.generation else {
            editor.invalidateScriptSelection(owner: owner)
            throw NotesPluginPanelError("工作目录列表已变化，请重新发送。")
        }
        entries[target.token] = (owner, generation)
        return target
    }

    func replace(_ token: String, text: String, editor: PageWorkspace, group: WorkspaceGroup) async throws {
        guard let turn = entries.removeValue(forKey: token) else { throw NotesPluginPanelError("选区授权已过期。") }
        defer { editor.invalidateScriptSelection(owner: turn.owner) }
        guard turn.generation == group.generation else { throw NotesPluginPanelError("工作目录列表已变化，请重新发送。") }
        try await editor.replaceScriptSelection(token: token, text: text, owner: turn.owner)
    }

    func release(_ token: String, editor: PageWorkspace) {
        if let turn = entries.removeValue(forKey: token) { editor.invalidateScriptSelection(owner: turn.owner) }
    }

    func releaseAll(editor: PageWorkspace) {
        for turn in entries.values { editor.invalidateScriptSelection(owner: turn.owner) }
        entries.removeAll()
    }
}
