package com.personalagent.feature.chat

import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.Clarification
import com.personalagent.core.model.ClarificationQuestion
import com.personalagent.core.model.ContextBudget
import com.personalagent.core.model.ConversationDetail
import com.personalagent.core.model.ConversationSummary
import com.personalagent.core.model.Message
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class ChatLogicTest {
    @Test
    fun findActiveClarificationSkipsAnsweredAndArchived() {
        val clar = Clarification(
            rootTurnId = "t1",
            round = 1,
            questions = listOf(ClarificationQuestion(id = "q1", prompt = "需要哪种格式？")),
        )
        val unansweredDetail = ConversationDetail(
            conversation = ConversationSummary(id = "c1", title = "T", updatedAt = "2026-04-10T00:00:00Z"),
            messages = listOf(
                Message(id = "u1", turnId = "t1", role = "user", content = "帮我写文档"),
                Message(id = "a1", turnId = "t1", role = "assistant", status = "completed", clarification = clar),
            ),
        )
        assertEquals("a1", findActiveClarification(unansweredDetail)?.id)

        val answeredDetail = unansweredDetail.copy(
            messages = unansweredDetail.messages + listOf(
                Message(id = "u2", turnId = "t2", role = "user", content = "Markdown", clarificationReplyTo = "t1"),
                Message(id = "a2", turnId = "t2", role = "assistant", status = "completed", content = "好的"),
            ),
        )
        assertNull(findActiveClarification(answeredDetail))

        // Failed clarification reply keeps the clarification active so the user can retry
        val failedReplyDetail = unansweredDetail.copy(
            messages = unansweredDetail.messages + listOf(
                Message(id = "u2", turnId = "t2", role = "user", content = "Markdown", clarificationReplyTo = "t1"),
                Message(id = "a2", turnId = "t2", role = "assistant", status = "failed"),
            ),
        )
        assertEquals("a1", findActiveClarification(failedReplyDetail)?.id)

        val archivedDetail = unansweredDetail.copy(
            conversation = unansweredDetail.conversation.copy(archived = true),
        )
        assertNull(findActiveClarification(archivedDetail))
    }

    @Test
    fun computeContextUsageMatchesModelBudgetAndDraftEstimate() {
        val model = ChatModel(
            id = "gpt-5",
            name = "GPT-5",
            providerName = "OpenAI",
            contextWindow = 100_000,
            outputReserve = 8_000,
            tokenizer = "cl100k_base",
        )
        val messages = listOf(
            Message(
                id = "a1",
                turnId = "t1",
                role = "assistant",
                modelId = "gpt-5",
                status = "completed",
                content = "你好世界",
                contextBudget = ContextBudget(
                    contextWindow = 100_000,
                    inputLimit = 92_000,
                    outputReserve = 8_000,
                    tokenizer = "cl100k_base",
                    cacheHitTokens = 2_000,
                    inputTokensEstimate = 4_000,
                    inputTokensActual = 4_000,
                    outputTokensActual = 1_000,
                    submitted = true,
                ),
            ),
        )
        val usage = computeContextUsage(model, messages, prompt = "继续分析")
        assertEquals(92_000, usage.limit)
        assertEquals(5_000, usage.usedTotal)
        assertEquals(0.05f, usage.fraction!!, 0.0001f)
        assertNotNull(usage.draftInput)
        assertEquals("2,000 Token（50%）", formatCacheUsageLabel(messages.first().contextBudget!!))
    }

    @Test
    fun builtinFailureMessageMapsKnownAndUnknownCodes() {
        assertEquals("表格数据核验或公式校验未通过，已阻断输出", builtinFailureMessage("TABLE_VERIFY_FAILED"))
        assertEquals("DeepSeek 调用超时", builtinFailureMessage("BUILTIN_TIMEOUT"))
        assertEquals("DeepSeek 服务暂时不可用", builtinFailureMessage("BUILTIN_UNKNOWN_CODE"))
        assertEquals("", builtinFailureMessage("OTHER"))
    }

    @Test
    fun computeContextUsagePreservesRingDuringQueuedAndGeneratingTurns() {
        val model = ChatModel(
            id = "gpt-5",
            name = "GPT-5",
            providerName = "OpenAI",
            contextWindow = 100_000,
            outputReserve = 8_000,
            tokenizer = "cl100k_base",
        )
        val completedAssistant = Message(
            id = "a1",
            turnId = "t1",
            role = "assistant",
            modelId = "gpt-5",
            status = "completed",
            content = "第一轮回答",
            contextBudget = ContextBudget(
                contextWindow = 100_000,
                inputLimit = 92_000,
                outputReserve = 8_000,
                tokenizer = "cl100k_base",
                inputTokensEstimate = 4_000,
                inputTokensActual = 4_000,
                outputTokensActual = 1_000,
                submitted = true,
            ),
        )
        // Queued turn has no contextBudget yet -> falls back to previous completed turn (5,000 / 100,000)
        val queuedMessages = listOf(
            completedAssistant,
            Message(id = "u2", turnId = "t2", role = "user", content = "继续"),
            Message(id = "a2", turnId = "t2", role = "assistant", modelId = "gpt-5", status = "queued"),
        )
        val queuedUsage = computeContextUsage(model, queuedMessages, prompt = "")
        assertEquals(5_000, queuedUsage.usedTotal)
        assertEquals(false, queuedUsage.isEstimatedDisplay)
        assertEquals(0.05f, queuedUsage.fraction!!, 0.0001f)

        // Generating turn after markSubmitted has inputTokensEstimate=6,200 (no actuals yet) -> reflects 6,200
        val generatingMessages = listOf(
            completedAssistant,
            Message(id = "u2", turnId = "t2", role = "user", content = "继续"),
            Message(
                id = "a2",
                turnId = "t2",
                role = "assistant",
                modelId = "gpt-5",
                status = "generating",
                contextBudget = ContextBudget(
                    contextWindow = 100_000,
                    inputLimit = 92_000,
                    outputReserve = 8_000,
                    tokenizer = "cl100k_base",
                    inputTokensEstimate = 6_200,
                    submitted = true,
                ),
            ),
        )
        val generatingUsage = computeContextUsage(model, generatingMessages, prompt = "")
        assertEquals(6_200, generatingUsage.usedTotal)
        assertEquals(true, generatingUsage.isEstimatedDisplay)
        assertEquals(0.062f, generatingUsage.fraction!!, 0.0001f)
    }

    @Test
    fun findActiveFollowUpMessageRespectsLatestTurnDismissalAndArchived() {
        val detail = ConversationDetail(
            conversation = ConversationSummary(id = "c1", title = "T", updatedAt = "2026-12-18T00:00:00Z"),
            messages = listOf(
                Message(id = "u1", turnId = "t1", role = "user", content = "你好"),
                Message(
                    id = "a1",
                    turnId = "t1",
                    role = "assistant",
                    status = "completed",
                    content = "你好",
                    followUpQuestions = listOf("问题一", "问题二"),
                ),
            ),
        )
        assertEquals("a1", findActiveFollowUpMessage(detail, dismissed = null)?.id)
        assertNull(findActiveFollowUpMessage(detail, dismissed = "c1" to "a1"))
        assertNull(findActiveFollowUpMessage(detail.copy(conversation = detail.conversation.copy(archived = true)), null))
        assertNull(
            findActiveFollowUpMessage(
                detail.copy(messages = detail.messages + Message(id = "u2", turnId = "t2", role = "user", content = "新问题")),
                null,
            ),
        )
    }
}
