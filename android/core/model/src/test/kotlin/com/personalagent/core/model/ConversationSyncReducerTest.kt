package com.personalagent.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationSyncReducerTest {
    @Test
    fun reducesFullTurnLifecycleAndBillingUpdate() {
        val initialList = listOf(
            ConversationSummary("conv-1", "旧对话", "2026-12-15T10:00:00.000Z"),
        )
        val initialDetail = ConversationDetail(
            conversation = initialList.first(),
            messages = emptyList(),
            lastEventId = "10",
        )

        val queued = ConversationSyncReducer.parse(
            SseEventType.TURN_QUEUED,
            """{"conversationId":"conv-1","turnId":"t-1","userMessageId":"u-1","assistantMessageId":"a-1","content":"你好","modelId":"ds/chat","updatedAt":"2026-12-15T10:01:00.000Z"}""",
        )!!
        val listAfterQueue = ConversationSyncReducer.applyToList(initialList, queued)
        assertEquals("queued", listAfterQueue.first().activeStatus)
        var detail = ConversationSyncReducer.applyToDetail(initialDetail, "11", queued)!!
        assertEquals(2, detail.messages.size)
        assertEquals("queued", detail.messages[1].status)

        val started = ConversationSyncReducer.parse(
            SseEventType.TURN_STARTED,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1"}""",
        )!!
        assertEquals("generating", ConversationSyncReducer.applyToList(listAfterQueue, started).first().activeStatus)
        detail = ConversationSyncReducer.applyToDetail(detail, "12", started)!!
        assertEquals("generating", detail.messages[1].status)

        val delta1 = ConversationSyncReducer.parse(
            SseEventType.MESSAGE_DELTA,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","text":"你好，"}""",
        )!!
        val delta2 = ConversationSyncReducer.parse(
            SseEventType.MESSAGE_DELTA,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","text":"世界"}""",
        )!!
        detail = ConversationSyncReducer.applyToDetail(detail, "13", delta1)!!
        // Stale event id <= lastEventId must be ignored
        detail = ConversationSyncReducer.applyToDetail(detail, "13", delta2)!!
        assertEquals("你好，", detail.messages[1].content)
        detail = ConversationSyncReducer.applyToDetail(detail, "14", delta2)!!
        assertEquals("你好，世界", detail.messages[1].content)

        val completed = ConversationSyncReducer.parse(
            SseEventType.TURN_COMPLETED,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","updatedAt":"2026-12-15T10:02:00.000Z","content":"你好，世界！"}""",
        )!!
        val listDone = ConversationSyncReducer.applyToList(listAfterQueue, completed)
        assertNull(listDone.first().activeStatus)
        assertEquals("a-1", listDone.first().unreadResult?.messageId)
        detail = ConversationSyncReducer.applyToDetail(detail, "15", completed)!!
        assertEquals("completed", detail.messages[1].status)
        assertEquals("你好，世界！", detail.messages[1].content)

        val billing = ConversationSyncReducer.parse(
            SseEventType.BILLING_UPDATED,
            """{"id":"bill-99","turnId":"t-1"}""",
        )!!
        detail = ConversationSyncReducer.applyToDetail(detail, "16", billing)!!
        assertEquals("bill-99", detail.messages[1].billingId)

        val read = ConversationSyncReducer.parse(
            SseEventType.CONVERSATION_RESULT_READ,
            """{"conversationId":"conv-1","messageId":"a-1"}""",
        )!!
        assertNull(ConversationSyncReducer.applyToList(listDone, read).first().unreadResult)
    }

    @Test
    fun updatesTransformDraftStatusOnCompletedAndFailed() {
        val detail = ConversationDetail(
            conversation = ConversationSummary("conv-1", "表格", "2026-12-15T10:00:00.000Z"),
            messages = listOf(
                Message(
                    id = "a-1",
                    turnId = "t-1",
                    role = "assistant",
                    status = "completed",
                    skill = SkillRun(
                        id = "table-transform",
                        name = "表格转换",
                        transformDraft = TransformDraft(draftId = "draft-1", status = "pending", outputFilename = "out.xlsx"),
                    ),
                ),
                Message(id = "a-2", turnId = "t-2", role = "assistant", status = "generating"),
            ),
            lastEventId = "20",
        )
        val completed = ConversationSyncReducer.parse(
            SseEventType.TURN_COMPLETED,
            """{"conversationId":"conv-1","turnId":"t-2","assistantMessageId":"a-2","updatedAt":"2026-12-15T10:03:00.000Z","executedDraftId":"draft-1"}""",
        )!!
        val next = ConversationSyncReducer.applyToDetail(detail, "21", completed)!!
        assertEquals("executed", next.messages[0].skill?.transformDraft?.status)
    }

    @Test
    fun parsesSkillCommandsAndHandlesAmbiguity() {
        val skills = listOf(
            Skill("generate-file", "1", "生成报告", "desc", "hint"),
            Skill("s-1", "1", "周报", "desc", "hint"),
            Skill("s-2", "1", "周报", "desc", "hint"),
        )
        val alias = readSkillCommand("/skills 生成文件 输出一份 PDF", skills)!!
        assertEquals("generate-file", alias.skill?.id)
        assertFalse(alias.ambiguous)
        assertEquals("输出一份 PDF", alias.request)

        val ambig = readSkillCommand("/skills 周报 整理本周进度", skills)!!
        assertNull(ambig.skill)
        assertTrue(ambig.ambiguous)
    }

    @Test
    fun estimatesDraftTokensForUtf8AndDefaultTokenizer() {
        assertEquals(6, estimateDraftTokens("你好", "utf8"))
        assertTrue(estimateDraftTokens("hello world 你好", "cl100k") > 4)
    }

    @Test
    fun appliesFollowUpQuestionsOnlyToCompletedAssistantMessage() {
        val detail = ConversationDetail(
            conversation = ConversationSummary("conv-1", "小说", "2026-12-18T10:00:00.000Z"),
            messages = listOf(
                Message(id = "u-1", turnId = "t-1", role = "user", content = "写一篇短篇"),
                Message(id = "a-1", turnId = "t-1", role = "assistant", status = "completed", content = "完成"),
                Message(id = "a-2", turnId = "t-2", role = "assistant", status = "generating", content = "生成中"),
            ),
            lastEventId = "30",
        )
        val event = ConversationSyncReducer.parse(
            SseEventType.MESSAGE_FOLLOW_UP_QUESTIONS,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","followUpQuestions":["继续续写下一章","调整结尾走向","导出成 PDF"]}""",
        )!!
        val next = ConversationSyncReducer.applyToDetail(detail, "31", event)!!
        assertEquals(listOf("继续续写下一章", "调整结尾走向", "导出成 PDF"), next.messages[1].followUpQuestions)
        assertNull(next.messages[2].followUpQuestions)

        val listBefore = listOf(detail.conversation)
        assertEquals(listBefore, ConversationSyncReducer.applyToList(listBefore, event))
    }

    @Test
    fun resolvesBuiltInFileReaderFormats() {
        assertEquals(FileReaderFormat.PDF, resolveFileReaderFormat("三楼的窗.pdf"))
        assertEquals(FileReaderFormat.DOCX, resolveFileReaderFormat("汇报.DOCX"))
        assertEquals(FileReaderFormat.XLSX, resolveFileReaderFormat("明细.xlsx"))
        assertEquals(FileReaderFormat.UNSUPPORTED, resolveFileReaderFormat("legacy.doc"))
        assertEquals(FileReaderFormat.UNSUPPORTED, resolveFileReaderFormat("legacy.xls"))
        assertNull(resolveFileReaderFormat("readme.md"))
    }
}
