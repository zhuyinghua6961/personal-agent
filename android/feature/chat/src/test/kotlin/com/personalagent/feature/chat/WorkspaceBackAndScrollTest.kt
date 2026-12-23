package com.personalagent.feature.chat

import androidx.activity.OnBackPressedCallback
import androidx.activity.OnBackPressedDispatcher
import com.personalagent.core.model.Message
import com.personalagent.core.model.TurnStepActivity
import com.personalagent.core.model.TurnStep
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceBackAndScrollTest {

    @Test
    fun dispatcherFallsThroughToDesktopWhenNoBackHandlerRegistered_reproducesBug() {
        var exitedToDesktop = false
        val dispatcher = OnBackPressedDispatcher { exitedToDesktop = true }

        // Before our fix, workspace subpages and drawer registered zero BackHandlers.
        assertFalse(dispatcher.hasEnabledCallbacks())
        dispatcher.onBackPressed()
        assertTrue(exitedToDesktop)
    }

    @Test
    fun dispatcherInterceptsSubpageAndOpensSidebarBeforeDoubleBackExit() {
        var exitedToDesktop = false
        var page = WorkspacePage.CHANGELOG
        var drawerOpen = false
        var promptCount = 0
        var lastPromptAt = 0L
        var nowMs = 1_000L

        val dispatcher = OnBackPressedDispatcher { exitedToDesktop = true }
        dispatcher.addCallback(
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    when (
                        val action = resolveWorkspaceBackAction(
                            state = WorkspaceBackState(
                                page = page,
                                isWideLayout = false,
                                drawerOpen = drawerOpen,
                            ),
                            nowMs = nowMs,
                            lastExitPromptAtMs = lastPromptAt,
                        )
                    ) {
                        WorkspaceBackAction.CloseDrawer -> drawerOpen = false
                        is WorkspaceBackAction.NavigateToPage -> page = action.page
                        WorkspaceBackAction.CancelVoiceInput,
                        WorkspaceBackAction.ExitClarificationReply,
                        -> Unit
                        WorkspaceBackAction.OpenDrawer -> drawerOpen = true
                        WorkspaceBackAction.PromptExit -> {
                            lastPromptAt = nowMs
                            promptCount++
                        }
                        WorkspaceBackAction.ExitToBackground -> exitedToDesktop = true
                    }
                }
            },
        )

        // 1. Changelog -> Settings
        dispatcher.onBackPressed()
        assertEquals(WorkspacePage.SETTINGS, page)
        assertFalse(exitedToDesktop)

        // 2. Settings -> Chat
        dispatcher.onBackPressed()
        assertEquals(WorkspacePage.CHAT, page)
        assertFalse(drawerOpen)
        assertFalse(exitedToDesktop)

        // 3. Chat (phone, drawer closed) -> opens sidebar conversation list
        dispatcher.onBackPressed()
        assertTrue(drawerOpen)
        assertFalse(exitedToDesktop)

        // 4. Sidebar open -> first back prompts instead of exiting immediately
        dispatcher.onBackPressed()
        assertEquals(1, promptCount)
        assertFalse(exitedToDesktop)

        // 5. After double-back window expires (> 2s) -> prompts again
        nowMs += DOUBLE_BACK_EXIT_WINDOW_MS + 500L
        dispatcher.onBackPressed()
        assertEquals(2, promptCount)
        assertFalse(exitedToDesktop)

        // 6. Second back within 2s -> exits cleanly to background
        nowMs += 800L
        dispatcher.onBackPressed()
        assertTrue(exitedToDesktop)
    }

    @Test
    fun backPriorityResolvesTransientStatesSubpagesAndTabletRoot() {
        // Subpages return to CHAT
        for (subpage in listOf(
            WorkspacePage.SKILLS,
            WorkspacePage.TASKS,
            WorkspacePage.QQ,
            WorkspacePage.ANNOUNCEMENTS,
            WorkspacePage.SETTINGS,
        )) {
            assertEquals(
                WorkspaceBackAction.NavigateToPage(WorkspacePage.CHAT),
                resolveWorkspaceBackAction(
                    WorkspaceBackState(page = subpage, isWideLayout = false, drawerOpen = false),
                    nowMs = 1_000L,
                    lastExitPromptAtMs = 0L,
                ),
            )
        }

        // Drawer open on subpage closes drawer first
        assertEquals(
            WorkspaceBackAction.CloseDrawer,
            resolveWorkspaceBackAction(
                WorkspaceBackState(page = WorkspacePage.SKILLS, isWideLayout = false, drawerOpen = true),
                nowMs = 1_000L,
                lastExitPromptAtMs = 0L,
            ),
        )

        // Voice recording and clarification reply mode exit before opening drawer
        assertEquals(
            WorkspaceBackAction.CancelVoiceInput,
            resolveWorkspaceBackAction(
                WorkspaceBackState(
                    page = WorkspacePage.CHAT,
                    isWideLayout = false,
                    drawerOpen = false,
                    voiceRecordingActive = true,
                ),
                nowMs = 1_000L,
                lastExitPromptAtMs = 0L,
            ),
        )
        assertEquals(
            WorkspaceBackAction.ExitClarificationReply,
            resolveWorkspaceBackAction(
                WorkspaceBackState(
                    page = WorkspacePage.CHAT,
                    isWideLayout = false,
                    drawerOpen = false,
                    replyingToClarification = true,
                ),
                nowMs = 1_000L,
                lastExitPromptAtMs = 0L,
            ),
        )

        // Wide/tablet layout has permanent sidebar so Chat goes straight to double-back exit guard
        assertEquals(
            WorkspaceBackAction.NavigateToPage(WorkspacePage.SETTINGS),
            resolveWorkspaceBackAction(
                WorkspaceBackState(
                    page = WorkspacePage.MAILBOXES,
                    isWideLayout = false,
                    drawerOpen = false,
                ),
                nowMs = 5_000L,
                lastExitPromptAtMs = 0L,
            ),
        )
        assertEquals(
            WorkspaceBackAction.NavigateToPage(WorkspacePage.SETTINGS),
            resolveWorkspaceBackAction(
                WorkspaceBackState(
                    page = WorkspacePage.MCP,
                    isWideLayout = false,
                    drawerOpen = false,
                    mcpReturnPage = WorkspacePage.SETTINGS,
                ),
                nowMs = 5_000L,
                lastExitPromptAtMs = 0L,
            ),
        )
        assertEquals(
            WorkspaceBackAction.NavigateToPage(WorkspacePage.CHAT),
            resolveWorkspaceBackAction(
                WorkspaceBackState(
                    page = WorkspacePage.MCP,
                    isWideLayout = false,
                    drawerOpen = false,
                    mcpReturnPage = WorkspacePage.CHAT,
                ),
                nowMs = 5_000L,
                lastExitPromptAtMs = 0L,
            ),
        )
        assertEquals(
            WorkspaceBackAction.PromptExit,
            resolveWorkspaceBackAction(
                WorkspaceBackState(page = WorkspacePage.CHAT, isWideLayout = true, drawerOpen = false),
                nowMs = 5_000L,
                lastExitPromptAtMs = 0L,
            ),
        )
        assertEquals(
            WorkspaceBackAction.ExitToBackground,
            resolveWorkspaceBackAction(
                WorkspaceBackState(page = WorkspacePage.CHAT, isWideLayout = true, drawerOpen = false),
                nowMs = 6_200L,
                lastExitPromptAtMs = 5_000L,
            ),
        )
    }

    @Test
    fun tallSingleTurnStreamingMessageDetectsNotAtBottomWhenScrolledUp() {
        // 3 items: [0: user, 1: 3000px tall streaming assistant, 2: 1dp bottom anchor]
        // Viewing the top/middle of the tall assistant message -> lastVisibleItemIndex is 1 (< 2)
        val midAnswerMetrics = BottomViewportMetrics(
            totalItemsCount = 3,
            lastVisibleItemIndex = 1,
            lastVisibleItemBottomPx = 2_400,
            viewportBottomPx = 1_000,
            canScrollForward = true,
        )
        assertEquals(Int.MAX_VALUE, midAnswerMetrics.distanceToBottomPx)
        assertFalse(midAnswerMetrics.isAtBottom(thresholdPx = 36))

        // Viewing the very bottom where the bottom anchor (index 2) is aligned with viewport bottom
        val pinnedBottomMetrics = BottomViewportMetrics(
            totalItemsCount = 3,
            lastVisibleItemIndex = 2,
            lastVisibleItemBottomPx = 1_000,
            viewportBottomPx = 1_000,
            canScrollForward = false,
        )
        assertEquals(0, pinnedBottomMetrics.distanceToBottomPx)
        assertTrue(pinnedBottomMetrics.isAtBottom(thresholdPx = 36))
    }

    @Test
    fun followControllerDetachesOnUpwardScrollAndDoesNotSnapBackUntilUserScrollsToBottom() {
        val controller = MessageStreamFollowController(initialAutoFollow = true)
        val nearBottomButDetached = BottomViewportMetrics(
            totalItemsCount = 3,
            lastVisibleItemIndex = 2,
            lastVisibleItemBottomPx = 1_008,
            viewportBottomPx = 1_000,
            canScrollForward = true,
        )
        val midScroll = BottomViewportMetrics(
            totalItemsCount = 3,
            lastVisibleItemIndex = 1,
            lastVisibleItemBottomPx = 2_000,
            viewportBottomPx = 1_000,
            canScrollForward = true,
        )
        val atTrueBottom = BottomViewportMetrics(
            totalItemsCount = 3,
            lastVisibleItemIndex = 2,
            lastVisibleItemBottomPx = 1_000,
            viewportBottomPx = 1_000,
            canScrollForward = false,
        )

        // User scrolls UP slightly (finger drags down -> deltaY > 0): immediately stop auto-follow
        assertFalse(controller.onUserPreScroll(deltaY = +8f))
        assertFalse(controller.autoFollow)

        // Even while still within threshold pixels of bottom, upward drag must NOT snap back to auto-follow
        assertFalse(controller.onViewportChanged(nearBottomButDetached, reattachThresholdPx = 24))
        assertFalse(controller.autoFollow)

        // User scrolls further up and then starts scrolling down midway through the answer
        assertFalse(controller.onUserPreScroll(deltaY = +120f))
        assertFalse(controller.onUserPreScroll(deltaY = -80f))
        assertFalse(controller.onViewportChanged(midScroll, reattachThresholdPx = 24))
        assertFalse(controller.autoFollow)

        // Once user manually scrolls down all the way to the true bottom, auto-follow re-attaches
        assertTrue(controller.onViewportChanged(atTrueBottom, reattachThresholdPx = 24))
        assertTrue(controller.autoFollow)

        // Locate request detaches, jump-to-bottom and new turn re-attach
        assertFalse(controller.onLocateMessageRequested())
        assertTrue(controller.onJumpToBottomClicked())
        assertFalse(controller.onUserPreScroll(deltaY = +40f))
        assertTrue(controller.onNewTurnSubmitted())
    }

    @Test
    fun streamTailSignatureReflectsReasoningAndContentGrowth() {
        val base = Message(
            id = "a1",
            turnId = "t1",
            role = "assistant",
            status = "generating",
            content = "Hello",
            steps = listOf(
                TurnStep(
                    id = "s1",
                    kind = "reasoning",
                    status = "running",
                    summary = "思考中",
                    activity = TurnStepActivity(resultSummary = "步骤1"),
                ),
            ),
        )
        val moreReasoning = base.copy(
            steps = listOf(base.steps!!.first().copy(summary = "思考中，继续推理")),
        )
        val moreContent = base.copy(content = "Hello world")

        val sigBase = computeStreamTailSignature(listOf(base))
        assertNotEquals(sigBase, computeStreamTailSignature(listOf(moreReasoning)))
        assertNotEquals(sigBase, computeStreamTailSignature(listOf(moreContent)))
    }
}
