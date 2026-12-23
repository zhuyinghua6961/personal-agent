package com.personalagent.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.math.BigInteger

@Serializable
data class ConversationEnvelopeEvent(
    val conversation: ConversationSummary,
)

@Serializable
data class TaskResultAddedEvent(
    val conversationId: String,
    val updatedAt: String,
    val assistantMessageId: String? = null,
)

@Serializable
data class ResultReadEvent(
    val conversationId: String,
    val messageId: String,
)

@Serializable
data class AttachmentRemovedEvent(
    val conversationId: String,
    val attachmentId: String,
)

@Serializable
data class TurnQueuedEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val userMessageId: String,
    val content: String = "",
    val modelId: String = "",
    val updatedAt: String,
    val attachments: List<Attachment>? = null,
    val scheduledRunId: String? = null,
    val clarificationReplyTo: String? = null,
)

@Serializable
data class TurnStartedEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
)

@Serializable
data class TurnSkillEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val skill: SkillRun,
)

@Serializable
data class TurnContextEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val contextBudget: ContextBudget,
    val projectSources: List<ProjectSource>? = null,
)

@Serializable
data class TurnStepEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val step: TurnStep,
)

@Serializable
data class TurnAgentEvent(
    val conversationId: String,
    val turnId: String = "",
    val assistantMessageId: String = "",
    val agent: AgentSessionSummary? = null,
    val activity: String = "",
)

@Serializable
data class TurnAgentInputsEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String = "",
    val accepting: Boolean = false,
)

@Serializable
data class TurnAgentInstructionEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val instruction: AgentInstruction,
)

@Serializable
data class ConversationFilesChangedEvent(
    val conversationId: String,
    val turnId: String = "",
    val assistantMessageId: String = "",
)

@Serializable
data class MessageDeltaEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val text: String,
    val answerCallId: String? = null,
)

@Serializable
data class MessageAnswerReplacedEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val content: String = "",
    val answerCallId: String,
    val replacedCallId: String = "",
)

@Serializable
data class MessageWebEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val web: WebActivity,
)

@Serializable
data class MessageFollowUpQuestionsEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val followUpQuestions: List<String> = emptyList(),
)

@Serializable
data class TurnCompletedEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val updatedAt: String,
    val answerCallId: String? = null,
    val content: String? = null,
    val clarification: Clarification? = null,
    val skill: SkillRun? = null,
    val artifacts: List<Artifact>? = null,
    val export: ExportResult? = null,
    val steps: List<TurnStep>? = null,
    val executedDraftId: String? = null,
    val supersededDraftId: String? = null,
)

@Serializable
data class TurnFailedEvent(
    val conversationId: String,
    val turnId: String,
    val assistantMessageId: String,
    val updatedAt: String,
    val answerCallId: String? = null,
    val content: String? = null,
    val skill: SkillRun? = null,
    val export: ExportResult? = null,
    val steps: List<TurnStep>? = null,
    val error: TurnError? = null,
    val resultUnread: Boolean? = null,
    val failedDraftId: String? = null,
)

sealed interface ParsedSyncEvent {
    data class ConversationCreated(val data: ConversationEnvelopeEvent) : ParsedSyncEvent
    data class ConversationUpdated(val data: ConversationEnvelopeEvent) : ParsedSyncEvent
    data class TaskResultAdded(val data: TaskResultAddedEvent) : ParsedSyncEvent
    data class ResultRead(val data: ResultReadEvent) : ParsedSyncEvent
    data class AttachmentRemoved(val data: AttachmentRemovedEvent) : ParsedSyncEvent
    data class EmailDraftUpdated(val data: EmailDraftUpdatedEvent) : ParsedSyncEvent
    data class TurnQueued(val data: TurnQueuedEvent) : ParsedSyncEvent
    data class TurnStarted(val data: TurnStartedEvent) : ParsedSyncEvent
    data class TurnSkill(val data: TurnSkillEvent) : ParsedSyncEvent
    data object ProjectUpdated : ParsedSyncEvent
    data class TurnContext(val data: TurnContextEvent) : ParsedSyncEvent
    data class TurnStepUpdated(val data: TurnStepEvent) : ParsedSyncEvent
    data class TurnAgent(val data: TurnAgentEvent) : ParsedSyncEvent
    data class TurnAgentConfirmation(val data: TurnAgentEvent) : ParsedSyncEvent
    data class TurnAgentInputs(val data: TurnAgentInputsEvent) : ParsedSyncEvent
    data class TurnAgentInstruction(val data: TurnAgentInstructionEvent) : ParsedSyncEvent
    data class ConversationFilesChanged(val data: ConversationFilesChangedEvent) : ParsedSyncEvent
    data class MessageDelta(val data: MessageDeltaEvent) : ParsedSyncEvent
    data class MessageAnswerReplaced(val data: MessageAnswerReplacedEvent) : ParsedSyncEvent
    data class MessageWeb(val data: MessageWebEvent) : ParsedSyncEvent
    data class MessageFollowUpQuestions(val data: MessageFollowUpQuestionsEvent) : ParsedSyncEvent
    data class TurnCompleted(val data: TurnCompletedEvent) : ParsedSyncEvent
    data class TurnFailed(val data: TurnFailedEvent) : ParsedSyncEvent
    data class BillingUpdated(val data: BillingUpdateEvent) : ParsedSyncEvent
}

object ConversationSyncReducer {
    private val json = Json { ignoreUnknownKeys = true }

    fun compareEventId(left: String, right: String): Int {
        val a = left.toBigIntegerOrNull() ?: BigInteger.ZERO
        val b = right.toBigIntegerOrNull() ?: BigInteger.ZERO
        return a.compareTo(b)
    }

    fun parse(eventType: SseEventType, rawData: String): ParsedSyncEvent? = runCatching {
        when (eventType) {
            SseEventType.CONVERSATION_CREATED -> ParsedSyncEvent.ConversationCreated(json.decodeFromString(rawData))
            SseEventType.CONVERSATION_UPDATED -> ParsedSyncEvent.ConversationUpdated(json.decodeFromString(rawData))
            SseEventType.CONVERSATION_TASK_RESULT_ADDED -> ParsedSyncEvent.TaskResultAdded(json.decodeFromString(rawData))
            SseEventType.CONVERSATION_RESULT_READ -> ParsedSyncEvent.ResultRead(json.decodeFromString(rawData))
            SseEventType.MESSAGE_ATTACHMENT_REMOVED -> ParsedSyncEvent.AttachmentRemoved(json.decodeFromString(rawData))
            SseEventType.EMAIL_DRAFT_UPDATED -> ParsedSyncEvent.EmailDraftUpdated(json.decodeFromString(rawData))
            SseEventType.TURN_QUEUED -> ParsedSyncEvent.TurnQueued(json.decodeFromString(rawData))
            SseEventType.TURN_STARTED -> ParsedSyncEvent.TurnStarted(json.decodeFromString(rawData))
            SseEventType.TURN_SKILL -> ParsedSyncEvent.TurnSkill(json.decodeFromString(rawData))
            SseEventType.PROJECT_UPDATED -> ParsedSyncEvent.ProjectUpdated
            SseEventType.TURN_CONTEXT -> ParsedSyncEvent.TurnContext(json.decodeFromString(rawData))
            SseEventType.TURN_STEP -> ParsedSyncEvent.TurnStepUpdated(json.decodeFromString(rawData))
            SseEventType.TURN_AGENT -> ParsedSyncEvent.TurnAgent(json.decodeFromString(rawData))
            SseEventType.TURN_AGENT_CONFIRMATION -> ParsedSyncEvent.TurnAgentConfirmation(json.decodeFromString(rawData))
            SseEventType.TURN_AGENT_INPUTS -> ParsedSyncEvent.TurnAgentInputs(json.decodeFromString(rawData))
            SseEventType.TURN_AGENT_INSTRUCTION -> ParsedSyncEvent.TurnAgentInstruction(json.decodeFromString(rawData))
            SseEventType.CONVERSATION_FILES_CHANGED -> ParsedSyncEvent.ConversationFilesChanged(json.decodeFromString(rawData))
            SseEventType.MESSAGE_DELTA -> ParsedSyncEvent.MessageDelta(json.decodeFromString(rawData))
            SseEventType.MESSAGE_ANSWER_REPLACED -> ParsedSyncEvent.MessageAnswerReplaced(json.decodeFromString(rawData))
            SseEventType.MESSAGE_WEB -> ParsedSyncEvent.MessageWeb(json.decodeFromString(rawData))
            SseEventType.MESSAGE_FOLLOW_UP_QUESTIONS -> ParsedSyncEvent.MessageFollowUpQuestions(json.decodeFromString(rawData))
            SseEventType.TURN_COMPLETED -> ParsedSyncEvent.TurnCompleted(json.decodeFromString(rawData))
            SseEventType.TURN_FAILED -> ParsedSyncEvent.TurnFailed(json.decodeFromString(rawData))
            SseEventType.BILLING_UPDATED -> ParsedSyncEvent.BillingUpdated(json.decodeFromString(rawData))
            SseEventType.ERROR -> null
        }
    }.getOrNull()

    fun sortHistory(list: List<ConversationSummary>): List<ConversationSummary> =
        list.sortedWith(compareByDescending<ConversationSummary> { it.updatedAt }.thenBy { it.id })

    fun applyToList(list: List<ConversationSummary>, event: ParsedSyncEvent): List<ConversationSummary> {
        when (event) {
            is ParsedSyncEvent.ConversationCreated -> {
                val incoming = event.data.conversation
                val previous = list.firstOrNull { it.id == incoming.id }
                val merged = incoming.copy(
                    activeStatus = incoming.activeStatus ?: previous?.activeStatus,
                    unreadResult = incoming.unreadResult ?: previous?.unreadResult,
                )
                return sortHistory(listOf(merged) + list.filterNot { it.id == incoming.id })
            }

            is ParsedSyncEvent.ConversationUpdated -> {
                val incoming = event.data.conversation
                val previous = list.firstOrNull { it.id == incoming.id }
                val merged = incoming.copy(
                    activeStatus = incoming.activeStatus ?: previous?.activeStatus,
                    unreadResult = incoming.unreadResult ?: previous?.unreadResult,
                )
                return sortHistory(listOf(merged) + list.filterNot { it.id == incoming.id })
            }

            is ParsedSyncEvent.TurnQueued -> {
                val next = list.map { item ->
                    if (item.id != event.data.conversationId) item
                    else item.copy(activeStatus = "queued", updatedAt = event.data.updatedAt)
                }
                return sortHistory(next)
            }

            is ParsedSyncEvent.TurnStarted -> {
                return list.map { item ->
                    if (item.id != event.data.conversationId) item
                    else item.copy(activeStatus = "generating")
                }
            }

            is ParsedSyncEvent.TurnCompleted -> {
                val next = list.map { item ->
                    if (item.id != event.data.conversationId) item
                    else item.copy(
                        activeStatus = null,
                        updatedAt = event.data.updatedAt,
                        unreadResult = UnreadResult(event.data.assistantMessageId, "completed"),
                    )
                }
                return sortHistory(next)
            }

            is ParsedSyncEvent.TurnFailed -> {
                val resultUnread = event.data.resultUnread ?: (event.data.error?.code != "TURN_CANCELLED")
                val next = list.map { item ->
                    if (item.id != event.data.conversationId) item
                    else item.copy(
                        activeStatus = null,
                        updatedAt = event.data.updatedAt,
                        unreadResult = if (resultUnread) UnreadResult(event.data.assistantMessageId, "failed") else item.unreadResult,
                    )
                }
                return sortHistory(next)
            }

            is ParsedSyncEvent.TaskResultAdded -> {
                val next = list.map { item ->
                    if (item.id != event.data.conversationId) item
                    else item.copy(
                        updatedAt = event.data.updatedAt,
                        unreadResult = event.data.assistantMessageId?.let { UnreadResult(it, "completed") } ?: item.unreadResult,
                    )
                }
                return sortHistory(next)
            }

            is ParsedSyncEvent.ResultRead -> {
                return list.map { item ->
                    if (item.id == event.data.conversationId && item.unreadResult?.messageId == event.data.messageId) {
                        item.copy(unreadResult = null)
                    } else {
                        item
                    }
                }
            }

            else -> return list
        }
    }

    fun applyBillingUpdate(detail: ConversationDetail?, update: BillingUpdateEvent): ConversationDetail? {
        if (detail == null || update.turnId.isNullOrBlank()) return detail
        return detail.copy(
            messages = detail.messages.map { msg ->
                if (msg.role == "assistant" && msg.turnId == update.turnId) {
                    val nextAgentTurnBilling = msg.agentTurnBilling || (update.agentTurn == true)
                    val nextBillingId = if (
                        update.agentReport != true &&
                        (msg.answerCallId.isNullOrBlank() || update.answerCallId == msg.answerCallId)
                    ) {
                        update.id
                    } else {
                        msg.billingId
                    }
                    msg.copy(
                        agentTurnBilling = nextAgentTurnBilling,
                        billingId = nextBillingId,
                    )
                } else {
                    msg
                }
            },
        )
    }

    fun applyToDetail(detail: ConversationDetail?, eventId: String, event: ParsedSyncEvent): ConversationDetail? {
        if (detail == null) return null
        if (event is ParsedSyncEvent.BillingUpdated) {
            return applyBillingUpdate(detail, event.data)
        }
        if (compareEventId(eventId, detail.lastEventId) <= 0) return detail

        return when (event) {
            ParsedSyncEvent.ProjectUpdated -> detail
            is ParsedSyncEvent.ConversationCreated, is ParsedSyncEvent.ConversationUpdated -> {
                val conv = when (event) {
                    is ParsedSyncEvent.ConversationCreated -> event.data.conversation
                    is ParsedSyncEvent.ConversationUpdated -> event.data.conversation
                    else -> return detail
                }
                if (conv.id == detail.conversation.id) {
                    detail.copy(conversation = conv, lastEventId = eventId)
                } else {
                    detail
                }
            }

            is ParsedSyncEvent.AttachmentRemoved -> {
                if (event.data.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        msg.copy(
                            attachments = msg.attachments?.filterNot { it.id == event.data.attachmentId },
                            artifacts = msg.artifacts?.filterNot { it.id == event.data.attachmentId },
                        )
                    },
                )
            }

            is ParsedSyncEvent.EmailDraftUpdated -> {
                if (event.data.conversationId != detail.conversation.id) return detail
                val updatedDraft = event.data.draft
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.role == "assistant" && msg.skill?.emailDraft?.draftId == updatedDraft.draftId) {
                            msg.copy(skill = msg.skill.copy(emailDraft = updatedDraft))
                        } else {
                            msg
                        }
                    },
                )
            }

            is ParsedSyncEvent.TaskResultAdded, is ParsedSyncEvent.ResultRead -> detail

            is ParsedSyncEvent.TurnQueued -> {
                val d = event.data
                if (d.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    conversation = detail.conversation.copy(updatedAt = d.updatedAt),
                    messages = detail.messages + listOf(
                        Message(
                            id = d.userMessageId,
                            turnId = d.turnId,
                            role = "user",
                            content = d.content,
                            attachments = d.attachments,
                            clarificationReplyTo = d.clarificationReplyTo,
                        ),
                        Message(
                            id = d.assistantMessageId,
                            turnId = d.turnId,
                            role = "assistant",
                            content = "",
                            modelId = d.modelId,
                            status = "queued",
                            queuedAt = d.updatedAt,
                            scheduledRunId = d.scheduledRunId,
                        ),
                    ),
                )
            }

            is ParsedSyncEvent.TurnStarted -> {
                if (event.data.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id == event.data.assistantMessageId) msg.copy(status = "generating", error = null) else msg
                    },
                )
            }

            is ParsedSyncEvent.TurnAgent -> {
                val d = event.data
                if (d.conversationId != detail.conversation.id) return detail
                val waitingConfirmation = d.activity == "tool.confirmation" ||
                    d.agent?.status == "waiting_confirmation"
                val shouldBackfillInputTurn = waitingConfirmation &&
                    !detail.conversation.archived &&
                    detail.agentInputTurnId.isNullOrBlank() &&
                    d.turnId.isNotBlank() &&
                    detail.messages.any { msg ->
                        msg.turnId == d.turnId && (msg.status == "queued" || msg.status == "generating")
                    }
                detail.copy(
                    lastEventId = eventId,
                    agentInputTurnId = if (shouldBackfillInputTurn) d.turnId else detail.agentInputTurnId,
                )
            }

            is ParsedSyncEvent.TurnAgentConfirmation,
            is ParsedSyncEvent.ConversationFilesChanged,
            -> {
                val eventConversationId = when (event) {
                    is ParsedSyncEvent.TurnAgentConfirmation -> event.data.conversationId
                    is ParsedSyncEvent.ConversationFilesChanged -> event.data.conversationId
                    else -> return detail
                }
                if (eventConversationId == detail.conversation.id) {
                    detail.copy(lastEventId = eventId)
                } else {
                    detail
                }
            }

            is ParsedSyncEvent.TurnAgentInputs -> {
                val d = event.data
                if (d.conversationId != detail.conversation.id) return detail
                val nextInputTurnId = when {
                    d.accepting -> d.turnId
                    detail.agentInputTurnId == d.turnId -> null
                    else -> detail.agentInputTurnId
                }
                detail.copy(
                    lastEventId = eventId,
                    agentInputTurnId = nextInputTurnId,
                )
            }

            is ParsedSyncEvent.TurnAgentInstruction -> {
                val d = event.data
                if (d.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id != d.assistantMessageId) return@map msg
                        val existing = msg.agentInstructions.orEmpty()
                        if (existing.any { it.id == d.instruction.id }) {
                            msg
                        } else {
                            msg.copy(agentInstructions = existing + d.instruction)
                        }
                    },
                )
            }

            is ParsedSyncEvent.MessageAnswerReplaced -> {
                val d = event.data
                if (d.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id != d.assistantMessageId) return@map msg
                        msg.copy(
                            content = d.content,
                            answerCallId = d.answerCallId,
                            answerReplaced = true,
                            billingId = null,
                        )
                    },
                )
            }

            is ParsedSyncEvent.MessageDelta -> {
                val d = event.data
                if (d.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id != d.assistantMessageId) return@map msg
                        if (!msg.answerCallId.isNullOrBlank() && d.answerCallId != msg.answerCallId) {
                            msg
                        } else {
                            msg.copy(
                                answerCallId = d.answerCallId,
                                content = msg.content + d.text,
                            )
                        }
                    },
                )
            }

            is ParsedSyncEvent.TurnSkill -> {
                if (event.data.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id == event.data.assistantMessageId) msg.copy(skill = event.data.skill) else msg
                    },
                )
            }

            is ParsedSyncEvent.TurnContext -> {
                if (event.data.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id == event.data.assistantMessageId) msg.copy(contextBudget = event.data.contextBudget, projectSources = event.data.projectSources ?: msg.projectSources) else msg
                    },
                )
            }

            is ParsedSyncEvent.TurnStepUpdated -> {
                if (event.data.conversationId != detail.conversation.id) return detail
                val step = event.data.step
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id != event.data.assistantMessageId) return@map msg
                        val existing = msg.steps.orEmpty()
                        val updatedSteps = if (existing.any { it.id == step.id }) {
                            existing.map { if (it.id == step.id) mergeTurnStep(it, step) else it }
                        } else {
                            existing + step
                        }
                        msg.copy(steps = updatedSteps)
                    },
                )
            }

            is ParsedSyncEvent.MessageWeb -> {
                if (event.data.conversationId != detail.conversation.id) return detail
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id == event.data.assistantMessageId) msg.copy(web = event.data.web) else msg
                    },
                )
            }

            is ParsedSyncEvent.MessageFollowUpQuestions -> {
                if (event.data.conversationId != detail.conversation.id) return detail
                val questions = event.data.followUpQuestions.takeIf { it.isNotEmpty() }
                detail.copy(
                    lastEventId = eventId,
                    messages = detail.messages.map { msg ->
                        if (msg.id == event.data.assistantMessageId && msg.role == "assistant" && msg.status == "completed") {
                            msg.copy(followUpQuestions = questions)
                        } else {
                            msg
                        }
                    },
                )
            }

            is ParsedSyncEvent.TurnCompleted -> {
                val d = event.data
                if (d.conversationId != detail.conversation.id) return detail
                val nextInputTurnId = if (detail.agentInputTurnId == d.turnId) null else detail.agentInputTurnId
                detail.copy(
                    lastEventId = eventId,
                    agentInputTurnId = nextInputTurnId,
                    conversation = detail.conversation.copy(updatedAt = d.updatedAt),
                    messages = detail.messages.map { msg ->
                        if (msg.id != d.assistantMessageId) {
                            val td = msg.skill?.transformDraft
                            if (td != null && d.executedDraftId != null && td.draftId == d.executedDraftId) {
                                return@map msg.copy(skill = msg.skill.copy(transformDraft = td.copy(status = "executed")))
                            }
                            if (td != null && d.supersededDraftId != null && td.draftId == d.supersededDraftId) {
                                return@map msg.copy(skill = msg.skill.copy(transformDraft = td.copy(status = "superseded")))
                            }
                            return@map msg
                        }
                        msg.copy(
                            status = "completed",
                            answerCallId = d.answerCallId ?: msg.answerCallId,
                            content = d.content ?: msg.content,
                            clarification = d.clarification ?: msg.clarification,
                            artifacts = d.artifacts ?: msg.artifacts,
                            export = d.export ?: msg.export,
                            skill = d.skill ?: msg.skill,
                            steps = mergeTurnSteps(msg.steps, d.steps),
                            error = null,
                        )
                    },
                )
            }

            is ParsedSyncEvent.TurnFailed -> {
                val d = event.data
                if (d.conversationId != detail.conversation.id) return detail
                val nextInputTurnId = if (detail.agentInputTurnId == d.turnId) null else detail.agentInputTurnId
                detail.copy(
                    lastEventId = eventId,
                    agentInputTurnId = nextInputTurnId,
                    conversation = detail.conversation.copy(updatedAt = d.updatedAt),
                    messages = detail.messages.map { msg ->
                        if (msg.id != d.assistantMessageId) {
                            val td = msg.skill?.transformDraft
                            if (td != null && d.failedDraftId != null && td.draftId == d.failedDraftId) {
                                return@map msg.copy(skill = msg.skill.copy(transformDraft = td.copy(status = "failed")))
                            }
                            return@map msg
                        }
                        msg.copy(
                            status = "failed",
                            answerCallId = d.answerCallId ?: msg.answerCallId,
                            content = d.content ?: msg.content,
                            artifacts = msg.artifacts,
                            export = d.export ?: msg.export,
                            skill = d.skill ?: msg.skill,
                            steps = mergeTurnSteps(msg.steps, d.steps),
                            error = d.error,
                        )
                    },
                )
            }

            is ParsedSyncEvent.BillingUpdated -> applyBillingUpdate(detail, event.data)
        }
    }

    /**
     * Replays SSE frames buffered while a `conversationDetail` HTTP snapshot was in flight,
     * applying only frames newer than the snapshot cursor (plus billing updates).
     */
    fun replayPendingFrames(
        snapshot: ConversationDetail,
        frames: List<Pair<String, ParsedSyncEvent>>,
    ): ConversationDetail {
        var current = snapshot
        for ((frameId, event) in frames) {
            if (event is ParsedSyncEvent.BillingUpdated) {
                current = applyBillingUpdate(current, event.data) ?: current
                continue
            }
            if (compareEventId(frameId, current.lastEventId) > 0) {
                current = applyToDetail(current, frameId, event) ?: current
            }
        }
        return current
    }

    private fun mergeTurnStep(previous: TurnStep, incoming: TurnStep): TurnStep {
        if (incoming.kind == "reasoning" && incoming.summary.isNullOrBlank() && !previous.summary.isNullOrBlank()) {
            return incoming.copy(summary = previous.summary)
        }
        return incoming
    }

    private fun mergeTurnSteps(existing: List<TurnStep>?, incoming: List<TurnStep>?): List<TurnStep>? {
        if (incoming == null) return existing
        if (existing.isNullOrEmpty()) return incoming
        val byId = existing.associateBy { it.id }
        val byKey = existing.mapNotNull { step ->
            step.stepKey?.takeIf { it.isNotBlank() }?.let { key -> key to step }
        }.toMap()
        return incoming.map { step ->
            val previous = byId[step.id] ?: step.stepKey?.takeIf { it.isNotBlank() }?.let { byKey[it] }
            if (previous != null) mergeTurnStep(previous, step) else step
        }
    }
}
