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

    @Test
    fun preservesLongMultilineReasoningSummaryAcrossEmptyStepAndCompletionUpdates() {
        val longSummary = buildString {
            append("第一段：核对前文人物关系与时间线。\n\n")
            repeat(40) { idx ->
                append("细节${idx + 1}：保留原始章节设定并检查连贯性。")
            }
        }
        assertTrue(longSummary.length > 600)

        val detail = ConversationDetail(
            conversation = ConversationSummary("conv-1", "思考过程", "2026-12-18T14:00:00.000Z"),
            messages = listOf(
                Message(id = "u-1", turnId = "t-1", role = "user", content = "分析这个问题"),
                Message(id = "a-1", turnId = "t-1", role = "assistant", status = "generating"),
            ),
            lastEventId = "40",
        )

        val escapedSummary = longSummary.replace("\n", "\\n")
        val initialReasoning = ConversationSyncReducer.parse(
            SseEventType.TURN_STEP,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","step":{"id":"step-r1","stepKey":"reasoning:1","kind":"reasoning","status":"running","summary":"$escapedSummary","startedAt":"2026-12-18T14:00:01.000Z"}}""",
        )!!
        var next = ConversationSyncReducer.applyToDetail(detail, "41", initialReasoning)!!
        assertEquals(longSummary, next.messages[1].steps?.single()?.summary)

        val statusOnlyUpdate = ConversationSyncReducer.parse(
            SseEventType.TURN_STEP,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","step":{"id":"step-r1","stepKey":"reasoning:1","kind":"reasoning","status":"running","summary":"","startedAt":"2026-12-18T14:00:01.000Z"}}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "42", statusOnlyUpdate)!!
        assertEquals(longSummary, next.messages[1].steps?.single()?.summary)

        val completedWithBlankSummary = ConversationSyncReducer.parse(
            SseEventType.TURN_COMPLETED,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","updatedAt":"2026-12-18T14:00:05.000Z","content":"最终回答","steps":[{"id":"step-r1","stepKey":"reasoning:1","kind":"reasoning","status":"completed","startedAt":"2026-12-18T14:00:01.000Z","finishedAt":"2026-12-18T14:00:04.000Z","durationMs":3000}]}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "43", completedWithBlankSummary)!!
        assertEquals("completed", next.messages[1].steps?.single()?.status)
        assertEquals(longSummary, next.messages[1].steps?.single()?.summary)

        val finalAuthoritative = "最终完整思考摘要\n第二行"
        val updatedWithAuthoritative = ConversationSyncReducer.parse(
            SseEventType.TURN_STEP,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","step":{"id":"step-r1","stepKey":"reasoning:1","kind":"reasoning","status":"completed","summary":"最终完整思考摘要\n第二行"}}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "44", updatedWithAuthoritative)!!
        assertEquals(finalAuthoritative, next.messages[1].steps?.single()?.summary)
    }

    @Test
    fun parsesAndMergesMcpToolAndConfirmationSteps() {
        val detail = ConversationDetail(
            conversation = ConversationSummary("conv-1", "MCP", "2026-12-18T18:00:00.000Z"),
            messages = listOf(
                Message(id = "u-1", turnId = "t-1", role = "user", content = "查一下待处理 Issue"),
                Message(id = "a-1", turnId = "t-1", role = "assistant", status = "generating"),
            ),
            lastEventId = "50",
        )
        val runningTool = ConversationSyncReducer.parse(
            SseEventType.TURN_STEP,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","step":{"id":"step-m1","stepKey":"mcp:1","kind":"mcp_tool","status":"running","activity":{"mcp":{"connectionId":"conn-1","name":"GitHub","tool":"查询 Issue","mode":"auto"}},"startedAt":"2026-12-18T18:00:01.000Z"}}""",
        )!!
        var next = ConversationSyncReducer.applyToDetail(detail, "51", runningTool)!!
        val runningStep = next.messages[1].steps?.single()!!
        assertEquals("mcp_tool", runningStep.kind)
        assertEquals("GitHub", runningStep.activity?.mcp?.name)
        assertEquals("查询 Issue", runningStep.activity?.mcp?.tool)
        assertEquals("auto", runningStep.activity?.mcp?.mode)

        val completedTurn = ConversationSyncReducer.parse(
            SseEventType.TURN_COMPLETED,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","updatedAt":"2026-12-18T18:00:03.000Z","content":"使用外部工具前，请确认要发送的信息。","steps":[{"id":"step-m1","stepKey":"mcp:1","kind":"mcp_tool","status":"failed","errorCode":"MCP_RATE_LIMITED","activity":{"mcp":{"connectionId":"conn-1","name":"GitHub","tool":"查询 Issue","mode":"auto","retryAt":"2026-12-18T18:01:00.000Z"}}},{"id":"step-c1","stepKey":"mcp_confirmation","kind":"mcp_confirmation","status":"completed","activity":{"mcp":{"confirmation":"pending","mode":"auto"}}}]}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "52", completedTurn)!!
        val steps = next.messages[1].steps.orEmpty()
        assertEquals(2, steps.size)
        assertEquals("MCP_RATE_LIMITED", steps[0].errorCode)
        assertEquals("2026-12-18T18:01:00.000Z", steps[0].activity?.mcp?.retryAt)
        assertEquals("pending", steps[1].activity?.mcp?.confirmation)
    }

    @Test
    fun handlesAgentInputsInstructionsAnswerReplacementAndTurnBilling() {
        val initial = ConversationDetail(
            conversation = ConversationSummary("conv-1", "多 Agent", "2026-12-21T10:00:00.000Z"),
            messages = listOf(
                Message(id = "u-1", turnId = "t-1", role = "user", content = "汇总两份报告"),
                Message(
                    id = "a-1",
                    turnId = "t-1",
                    role = "assistant",
                    status = "generating",
                    content = "旧草稿内容",
                    answerCallId = "call-old",
                    billingId = "bill-old",
                ),
            ),
            lastEventId = "100",
        )

        val openInputs = ConversationSyncReducer.parse(
            SseEventType.TURN_AGENT_INPUTS,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","accepting":true}""",
        )!!
        var next = ConversationSyncReducer.applyToDetail(initial, "101", openInputs)!!
        assertEquals("t-1", next.agentInputTurnId)

        val instruction = ConversationSyncReducer.parse(
            SseEventType.TURN_AGENT_INSTRUCTION,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","instruction":{"id":"1","content":"优先对比 Q4 数据","at":"2026-12-21T10:01:00.000Z"}}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "102", instruction)!!
        // Duplicate instruction id must not be appended twice
        next = ConversationSyncReducer.applyToDetail(next, "103", instruction)!!
        assertEquals(1, next.messages[1].agentInstructions?.size)
        assertEquals("优先对比 Q4 数据", next.messages[1].agentInstructions?.single()?.content)

        val agentEvent = ConversationSyncReducer.parse(
            SseEventType.TURN_AGENT,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1"}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "104", agentEvent)!!
        assertEquals("104", next.lastEventId)

        val confirmEvent = ConversationSyncReducer.parse(
            SseEventType.TURN_AGENT_CONFIRMATION,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1"}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "105", confirmEvent)!!
        assertEquals("105", next.lastEventId)

        val filesEvent = ConversationSyncReducer.parse(
            SseEventType.CONVERSATION_FILES_CHANGED,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1"}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "106", filesEvent)!!
        assertEquals("106", next.lastEventId)

        val replaced = ConversationSyncReducer.parse(
            SseEventType.MESSAGE_ANSWER_REPLACED,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","content":"","answerCallId":"call-new","replacedCallId":"call-old"}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "107", replaced)!!
        assertEquals("", next.messages[1].content)
        assertEquals("call-new", next.messages[1].answerCallId)
        assertTrue(next.messages[1].answerReplaced)
        assertNull(next.messages[1].billingId)

        val staleDelta = ConversationSyncReducer.parse(
            SseEventType.MESSAGE_DELTA,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","answerCallId":"call-old","text":"旧分片"}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "108", staleDelta)!!
        assertEquals("", next.messages[1].content)

        val newDelta = ConversationSyncReducer.parse(
            SseEventType.MESSAGE_DELTA,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","answerCallId":"call-new","text":"新回答"}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "109", newDelta)!!
        assertEquals("新回答", next.messages[1].content)

        // Delivered child report enables turn billing without overwriting main answer billingId
        val reportBill = ConversationSyncReducer.parse(
            SseEventType.BILLING_UPDATED,
            """{"id":"bill-report","turnId":"t-1","agentTurn":true,"agentReport":true}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "110", reportBill)!!
        assertTrue(next.messages[1].agentTurnBilling)
        assertNull(next.messages[1].billingId)

        // Stale answer call bill must not overwrite billingId
        val staleAnswerBill = ConversationSyncReducer.parse(
            SseEventType.BILLING_UPDATED,
            """{"id":"bill-old","turnId":"t-1","answerCallId":"call-old","agentTurn":true,"agentReport":false}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "111", staleAnswerBill)!!
        assertNull(next.messages[1].billingId)

        val currentAnswerBill = ConversationSyncReducer.parse(
            SseEventType.BILLING_UPDATED,
            """{"id":"bill-new","turnId":"t-1","answerCallId":"call-new","agentTurn":true,"agentReport":false}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "112", currentAnswerBill)!!
        assertEquals("bill-new", next.messages[1].billingId)
        assertTrue(next.messages[1].agentTurnBilling)

        val closeOtherTurn = ConversationSyncReducer.parse(
            SseEventType.TURN_AGENT_INPUTS,
            """{"conversationId":"conv-1","turnId":"t-other","assistantMessageId":"a-x","accepting":false}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "113", closeOtherTurn)!!
        assertEquals("t-1", next.agentInputTurnId)

        val completed = ConversationSyncReducer.parse(
            SseEventType.TURN_COMPLETED,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","answerCallId":"call-new","updatedAt":"2026-12-21T10:02:00.000Z","content":"新回答完成"}""",
        )!!
        next = ConversationSyncReducer.applyToDetail(next, "114", completed)!!
        assertNull(next.agentInputTurnId)
        assertEquals("新回答完成", next.messages[1].content)
        assertEquals("call-new", next.messages[1].answerCallId)
    }

    @Test
    fun replaysBufferedEventsOntoStaleDetailSnapshotAndBackfillsConfirmationTurn() {
        val staleSnapshot = ConversationDetail(
            conversation = ConversationSummary(id = "conv-1", title = "多 Agent", updatedAt = "2026-12-23T00:00:00.000Z"),
            messages = listOf(
                Message(id = "u-1", turnId = "t-1", role = "user", content = "查一下", status = "completed"),
                Message(id = "a-1", turnId = "t-1", role = "assistant", content = "", status = "generating"),
            ),
            lastEventId = "100",
            agentInputTurnId = null,
        )

        val oldInputs = ConversationSyncReducer.parse(
            SseEventType.TURN_AGENT_INPUTS,
            """{"conversationId":"conv-1","turnId":"t-old","assistantMessageId":"a-0","accepting":true}""",
        )!!
        val newerInputs = ConversationSyncReducer.parse(
            SseEventType.TURN_AGENT_INPUTS,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","accepting":true}""",
        )!!
        val replayed = ConversationSyncReducer.replayPendingFrames(
            staleSnapshot,
            listOf("99" to oldInputs, "101" to newerInputs),
        )
        assertEquals("101", replayed.lastEventId)
        assertEquals("t-1", replayed.agentInputTurnId)

        // Even if turn.agent.inputs was absent, a subagent waiting_confirmation event for an active turn backfills agentInputTurnId.
        val subagentConfirm = ConversationSyncReducer.parse(
            SseEventType.TURN_AGENT,
            """{"conversationId":"conv-1","turnId":"t-1","assistantMessageId":"a-1","activity":"tool.confirmation","agent":{"sessionId":"s-1","taskId":"task-1","name":"helper","status":"waiting_confirmation","version":1}}""",
        )!!
        val backfilled = ConversationSyncReducer.applyToDetail(staleSnapshot, "102", subagentConfirm)!!
        assertEquals("t-1", backfilled.agentInputTurnId)

        // Completed turns must not be backfilled.
        val completedSnapshot = staleSnapshot.copy(
            messages = staleSnapshot.messages.map { it.copy(status = "completed") },
        )
        val untouched = ConversationSyncReducer.applyToDetail(completedSnapshot, "103", subagentConfirm)!!
        assertNull(untouched.agentInputTurnId)
    }
}
