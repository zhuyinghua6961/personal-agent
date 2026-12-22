package com.personalagent.core.model

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentModelsTest {
    @Test
    fun deduplicatesReasoningByCallIdAndFindsActiveStep() {
        val items = listOf(
            AgentActivity(id = "5", kind = "reasoning", status = "running", callId = "c-1", summary = "最新思考"),
            AgentActivity(id = "4", kind = "reasoning", status = "running", callId = "c-1", summary = "旧思考"),
            AgentActivity(id = "3", kind = "hint", status = "running", summary = "补充提示"),
            AgentActivity(id = "2", kind = "tool.started", status = "running", tool = "web_search"),
            AgentActivity(id = "1", kind = "reasoning", status = "running", callId = null, summary = "无 callId 思考"),
        )
        val filtered = latestAgentProgress(items)
        assertEquals(listOf("5", "3", "2", "1"), filtered.map { it.id })
        assertEquals("2", activeAgentStep(items)?.id)

        val completedItems = items.mapIndexed { idx, item ->
            if (idx == 0) item.copy(status = "completed") else item
        }
        assertNull(activeAgentStep(completedItems))
    }

    @Test
    fun mergesActiveSessionsAheadWithoutDuplicates() {
        val active = listOf(
            AgentSessionSummary(sessionId = "s-2", name = "mark", status = "running", version = 2),
        )
        val paged = listOf(
            AgentSessionSummary(sessionId = "s-3", name = "jobs", status = "completed", version = 1),
            AgentSessionSummary(sessionId = "s-2", name = "mark", status = "queued", version = 1),
        )
        val merged = mergeAgentSessions(active, paged)
        assertEquals(listOf("s-2", "s-3"), merged.map { it.sessionId })
        assertEquals("running", merged.first().status)
    }

    @Test
    fun mapsLabelsAndSerializesInstructionRequestWithoutDefaults() {
        assertEquals("等待确认", agentStatusLabel("waiting_confirmation"))
        assertEquals("状态更新", agentStatusLabel("unknown_status"))
        assertEquals("请求在主对话确认", agentActionLabel("skill.review_requested"))
        assertEquals("任务进度", agentActionLabel("unknown_kind"))

        val json = Json { encodeDefaults = false }
        val encoded = json.encodeToString(SubmitAgentInstructionRequest(operationId = "op-1", content = "补查来源"))
        assertTrue(encoded.contains("\"operationId\":\"op-1\""))
        assertTrue(encoded.contains("\"content\":\"补查来源\""))
    }

    @Test
    fun mapsAgentErrorMessagesAndDeduplicatesAdjacentAdoptedReport() {
        assertEquals("任务已中断", agentErrorMessage("AGENT_INTERRUPTED"))
        assertEquals("已按指令停止联网检索", agentErrorMessage("BUILTIN_WEB_NOT_ALLOWED"))
        assertEquals("执行异常（CUSTOM_CODE）", agentErrorMessage("CUSTOM_CODE"))

        val ascending = listOf(
            AgentActivity(id = "1", kind = "started", attemptId = "a1"),
            AgentActivity(id = "2", kind = "completed", attemptId = "a1", report = JsonPrimitive("report body")),
            AgentActivity(id = "3", kind = "report.adopted", attemptId = "a1", report = JsonPrimitive("report body")),
            AgentActivity(id = "4", kind = "report.adopted", attemptId = "a2", report = JsonPrimitive("other")),
        )
        assertEquals(setOf("3"), duplicateAdoptedReportIds(ascending))
    }

    @Test
    fun decodesMainTrajectorySubagentStepActivity() {
        val json = Json { ignoreUnknownKeys = true }
        val step = json.decodeFromString<TurnStep>(
            """{"id":"10","stepKey":"agent-task:t1","kind":"agent","status":"running","startedAt":"2026-12-22T12:00:00Z","activity":{"agent":{"sessionId":"s1","taskId":"t1","name":"mark","goal":"核对财报","status":"waiting_confirmation","version":2}}}""",
        )
        assertEquals("agent", step.kind)
        assertEquals("s1", step.activity?.agent?.sessionId)
        assertEquals("mark", step.activity?.agent?.name)
        assertEquals("核对财报", step.activity?.agent?.goal)
        assertEquals("waiting_confirmation", step.activity?.agent?.status)
        assertEquals(2, step.activity?.agent?.version)
    }

    @Test
    fun isolatesPerSessionRevisionsAndAutoOpensOnlyUnseenConfirmations() {
        val revisions = mapOf("s-a" to 2, "s-b" to 5)
        assertEquals(3, agentThreadRevision("s-a", globalRevision = 1, sessionRevisions = revisions))
        assertEquals(6, agentThreadRevision("s-b", globalRevision = 1, sessionRevisions = revisions))
        assertEquals(1, agentThreadRevision("s-c", globalRevision = 1, sessionRevisions = revisions))

        // Concurrent sibling update to s-b leaves s-a revision untouched and never overwrites it.
        val nextRevisions = revisions + ("s-b" to 6)
        assertEquals(3, agentThreadRevision("s-a", globalRevision = 1, sessionRevisions = nextRevisions))
        assertEquals(7, agentThreadRevision("s-b", globalRevision = 1, sessionRevisions = nextRevisions))

        // Global revision bump advances every session.
        assertEquals(4, agentThreadRevision("s-a", globalRevision = 2, sessionRevisions = nextRevisions))
        assertEquals(8, agentThreadRevision("s-b", globalRevision = 2, sessionRevisions = nextRevisions))

        assertTrue(shouldAutoOpenAgentConfirmations(listOf("c1"), emptySet(), autoOpen = true))
        assertEquals(false, shouldAutoOpenAgentConfirmations(listOf("c1"), emptySet(), autoOpen = false))
        assertEquals(false, shouldAutoOpenAgentConfirmations(listOf("c1"), setOf("c1"), autoOpen = true))
        assertTrue(shouldAutoOpenAgentConfirmations(listOf("c1", "c2"), setOf("c1"), autoOpen = true))
        assertEquals(false, shouldAutoOpenAgentConfirmations(emptyList(), emptySet(), autoOpen = true))

        assertTrue(shouldRefreshAgentConfirmations(activity = "tool.confirmation", agentStatus = "waiting_confirmation"))
        assertTrue(shouldRefreshAgentConfirmations(activity = "tool.confirmation", agentStatus = "running"))
        assertTrue(shouldRefreshAgentConfirmations(activity = "custom", agentStatus = "waiting_confirmation"))
        assertTrue(shouldRefreshAgentConfirmations(activity = "interrupted", agentStatus = "interrupted"))
        assertTrue(shouldRefreshAgentConfirmations(activity = "tool.started", agentStatus = "running"))
        assertTrue(shouldRefreshAgentConfirmations(activity = "", agentStatus = null))
        assertEquals(false, shouldRefreshAgentConfirmations(activity = "reasoning", agentStatus = "running"))
        assertEquals(false, shouldRefreshAgentConfirmations(activity = "tool.completed", agentStatus = "running"))
        assertEquals(false, shouldRefreshAgentConfirmations(activity = "model.started", agentStatus = "running"))
    }
}
