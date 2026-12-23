package com.personalagent.feature.chat

internal enum class WorkspacePage {
    CHAT,
    FILES,
    SKILLS,
    TASKS,
    QQ,
    ANNOUNCEMENTS,
    SETTINGS,
    MAILBOXES,
    CHANGELOG,
    MCP,
}

internal data class WorkspaceBackState(
    val page: WorkspacePage,
    val isWideLayout: Boolean,
    val drawerOpen: Boolean,
    val voiceRecordingActive: Boolean = false,
    val replyingToClarification: Boolean = false,
    val mcpReturnPage: WorkspacePage = WorkspacePage.CHAT,
)

internal sealed interface WorkspaceBackAction {
    data object CloseDrawer : WorkspaceBackAction
    data class NavigateToPage(val page: WorkspacePage) : WorkspaceBackAction
    data object CancelVoiceInput : WorkspaceBackAction
    data object ExitClarificationReply : WorkspaceBackAction
    data object OpenDrawer : WorkspaceBackAction
    data object PromptExit : WorkspaceBackAction
    data object ExitToBackground : WorkspaceBackAction
}

internal const val DOUBLE_BACK_EXIT_WINDOW_MS: Long = 2_000L

internal fun resolveWorkspaceBackAction(
    state: WorkspaceBackState,
    nowMs: Long,
    lastExitPromptAtMs: Long,
): WorkspaceBackAction {
    if (!state.isWideLayout && state.page != WorkspacePage.CHAT && state.drawerOpen) {
        return WorkspaceBackAction.CloseDrawer
    }

    when (state.page) {
        WorkspacePage.CHANGELOG,
        WorkspacePage.MAILBOXES,
        -> return WorkspaceBackAction.NavigateToPage(WorkspacePage.SETTINGS)
        WorkspacePage.MCP -> return WorkspaceBackAction.NavigateToPage(state.mcpReturnPage)
        WorkspacePage.SETTINGS,
        WorkspacePage.FILES,
        WorkspacePage.SKILLS,
        WorkspacePage.TASKS,
        WorkspacePage.QQ,
        WorkspacePage.ANNOUNCEMENTS,
        -> return WorkspaceBackAction.NavigateToPage(WorkspacePage.CHAT)
        WorkspacePage.CHAT -> Unit
    }

    if (state.voiceRecordingActive) {
        return WorkspaceBackAction.CancelVoiceInput
    }
    if (state.replyingToClarification) {
        return WorkspaceBackAction.ExitClarificationReply
    }

    if (!state.isWideLayout && !state.drawerOpen) {
        return WorkspaceBackAction.OpenDrawer
    }

    return if (lastExitPromptAtMs > 0L && nowMs - lastExitPromptAtMs in 0L..DOUBLE_BACK_EXIT_WINDOW_MS) {
        WorkspaceBackAction.ExitToBackground
    } else {
        WorkspaceBackAction.PromptExit
    }
}
