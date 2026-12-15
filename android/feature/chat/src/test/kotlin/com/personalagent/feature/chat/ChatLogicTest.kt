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
}
