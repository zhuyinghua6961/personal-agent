package com.personalagent.core.model

import kotlinx.serialization.Serializable

@Serializable
data class UnreadResult(
    val messageId: String,
    val status: String,
)

@Serializable
data class ConversationSummary(
    val id: String,
    val title: String,
    val updatedAt: String,
    val pinned: Boolean = false,
    val archived: Boolean = false,
    val activeStatus: String? = null,
    val unreadResult: UnreadResult? = null,
    val projectId: String? = null,
    val projectReferenceEnabled: Boolean = true,
)

@Serializable
data class TurnError(
    val code: String = "",
    val message: String = "",
)

@Serializable
data class WebSourceCitation(
    val start: Int,
    val end: Int,
)

@Serializable
data class WebSource(
    val url: String,
    val title: String = "",
    val hasText: Boolean? = null,
    val kind: String? = null,
    val clipped: Boolean? = null,
    val stepKey: String? = null,
    val snapshotId: String? = null,
    val fetchedAt: String? = null,
    val excerpted: Boolean? = null,
    val citations: List<WebSourceCitation>? = null,
)

@Serializable
data class WebCall(
    val id: String = "",
    val action: String = "",
    val status: String = "",
    val errorCode: String? = null,
)

@Serializable
data class WebActivity(
    val errorCode: String? = null,
    val calls: List<WebCall> = emptyList(),
    val sources: List<WebSource> = emptyList(),
)

@Serializable
data class ContextBudget(
    val contextWindow: Int = 0,
    val inputLimit: Int = 0,
    val outputReserve: Int = 0,
    val tokenizer: String = "",
    val cacheHitTokens: Int? = null,
    val cacheMissTokens: Int? = null,
    val cacheWriteTokens: Int? = null,
    val inputTokensEstimate: Int = 0,
    val inputTokensActual: Int? = null,
    val outputTokensActual: Int? = null,
    val submitted: Boolean? = null,
    val baseTokens: Int? = null,
    val historyTokens: Int? = null,
    val attachmentTokens: Int? = null,
    val webTokens: Int? = null,
    val compressionBeforeTokens: Int? = null,
    val summaryStatus: String? = null,
)

@Serializable
data class TurnStepActivity(
    val agent: TurnStepAgent? = null,
    val mcp: McpStepActivity? = null,
    val skillStage: String? = null,
    val tool: String? = null,
    val inputSummary: String? = null,
    val sourceRange: String? = null,
    val resultSummary: String? = null,
    val visualModel: String? = null,
    val returnedCount: Int? = null,
    val usedCount: Int? = null,
    val sources: List<WebSource>? = null,
    val result: String? = null,
    val retryOf: String? = null,
    val beforeTokens: Int? = null,
    val afterTokens: Int? = null,
)

@Serializable
data class TurnStep(
    val id: String,
    val stepKey: String? = null,
    val kind: String,
    val status: String,
    val providerId: String? = null,
    val modelId: String? = null,
    val summary: String? = null,
    val errorCode: String? = null,
    val activity: TurnStepActivity? = null,
    val startedAt: String = "",
    val finishedAt: String? = null,
    val durationMs: Long? = null,
)

@Serializable
data class Skill(
    val id: String,
    val version: String = "",
    val name: String,
    val description: String = "",
    val inputHint: String = "",
    val locked: Boolean = false,
)

@Serializable
data class SkillDraft(
    val name: String,
    val description: String = "",
    val inputHint: String = "",
    val instructions: String = "",
)

@Serializable
data class SkillCoverage(
    val sourcesRead: Int? = null,
    val sourcesPlanned: Int? = null,
    val segmentsRead: Int? = null,
    val segmentsPlanned: Int? = null,
    val webSourcesUsed: Int? = null,
    val totalMatch: Int? = null,
    val readCount: Int? = null,
    val batchesCompleted: Int? = null,
    val totalBatches: Int? = null,
)

@Serializable
data class TransformDraftSource(
    val alias: String = "",
    val fileName: String? = null,
    val sheet: String? = null,
    val validRows: Int? = null,
    val excludedSummaryRows: List<Int>? = null,
    val excludedHiddenRows: Int? = null,
)

@Serializable
data class TransformDraftMapping(
    val targetSheet: String = "",
    val targetCol: String = "",
    val targetHeader: String? = null,
    val source: String = "",
    val targetType: String = "",
    val scale: Int? = null,
    val startRow: Int? = null,
    val required: Boolean? = null,
)

@Serializable
data class TransformDraftCheck(
    val name: String? = null,
    val status: String? = null,
    val sourceSum: String? = null,
    val targetSum: String? = null,
    val delta: String? = null,
    val scaleFactor: String? = null,
    val kind: String? = null,
    val expectedRows: Int? = null,
    val actualRows: Int? = null,
)

@Serializable
data class TransformPreviewRegion(
    val sheet: String? = null,
    val columns: List<String>? = null,
    val rows: List<List<String>>? = null,
    val totalOutputRows: Int? = null,
)

@Serializable
data class TransformPreview(
    val sheet: String? = null,
    val columns: List<String>? = null,
    val rows: List<List<String>>? = null,
    val totalOutputRows: Int? = null,
    val regions: List<TransformPreviewRegion>? = null,
)

@Serializable
data class TransformWarning(
    val code: String? = null,
    val message: String = "",
)

@Serializable
data class TransformDraft(
    val draftId: String,
    val status: String = "pending",
    val outputFilename: String = "",
    val summary: String? = null,
    val templateName: String? = null,
    val sources: List<TransformDraftSource>? = null,
    val mappings: List<TransformDraftMapping>? = null,
    val formulaColumns: List<String>? = null,
    val operations: List<String>? = null,
    val preview: TransformPreview? = null,
    val warnings: List<TransformWarning>? = null,
    val preflightChecks: List<TransformDraftCheck>? = null,
)

@Serializable
data class TransformConfirm(
    val draftId: String,
)

@Serializable
data class SkillRun(
    val id: String = "",
    val version: String = "",
    val name: String = "",
    val status: String = "",
    val activation: String = "",
    val draft: SkillDraft? = null,
    val draftSaved: Boolean? = null,
    val transformDraft: TransformDraft? = null,
    val emailDraft: EmailActionDraft? = null,
    val savedAttachments: List<EmailAttachmentFile>? = null,
    val citationUrls: List<String>? = null,
    val coverage: SkillCoverage? = null,
)

@Serializable
data class ExportRequest(
    val format: String,
    val sourceMessageId: String? = null,
)

@Serializable
data class ExportResult(
    val format: String,
    val status: String,
    val error: TurnError? = null,
)

@Serializable
data class Artifact(
    val id: String,
    val name: String,
    val format: String = "",
    val contentType: String = "",
    val size: Long = 0L,
)

@Serializable
data class Attachment(
    val id: String,
    val name: String,
    val previewable: Boolean? = null,
    val sourceKind: String? = null,
    val sourceMeta: EmailAttachmentSourceMeta? = null,
)

@Serializable
data class ClarificationOption(
    val id: String,
    val label: String,
)

@Serializable
data class ClarificationQuestion(
    val id: String,
    val prompt: String,
    val required: Boolean = false,
    val options: List<ClarificationOption>? = null,
    val recommended: String? = null,
    val recommendationReason: String? = null,
)

@Serializable
data class Clarification(
    val rootTurnId: String = "",
    val round: Int = 1,
    val questions: List<ClarificationQuestion> = emptyList(),
    val deferred: Boolean? = null,
)

@Serializable
data class ClarificationAnswer(
    val questionId: String,
    val optionId: String? = null,
    val text: String? = null,
    val skipped: Boolean? = null,
)

@Serializable
data class ClarificationReply(
    val turnId: String,
    val answers: List<ClarificationAnswer>? = null,
)

@Serializable
data class Message(
    val id: String,
    val turnId: String,
    val role: String,
    val billingId: String? = null,
    val agentTurnBilling: Boolean = false,
    val answerCallId: String? = null,
    val answerReplaced: Boolean = false,
    val content: String = "",
    val modelId: String? = null,
    val status: String? = null,
    val error: TurnError? = null,
    val web: WebActivity? = null,
    val attachments: List<Attachment>? = null,
    val emailAttachments: List<EmailAttachmentFile>? = null,
    val artifacts: List<Artifact>? = null,
    val export: ExportResult? = null,
    val steps: List<TurnStep>? = null,
    val contextBudget: ContextBudget? = null,
    val queuedAt: String? = null,
    val skill: SkillRun? = null,
    val scheduledRunId: String? = null,
    val sourceConversationId: String? = null,
    val clarification: Clarification? = null,
    val clarificationReplyTo: String? = null,
    val followUpQuestions: List<String>? = null,
    val agentInstructions: List<AgentInstruction>? = null,
    val projectSources: List<ProjectSource>? = null,
)

@Serializable
data class ConversationDetail(
    val conversation: ConversationSummary,
    val messages: List<Message> = emptyList(),
    val lastEventId: String = "0",
    val scheduledExecution: Boolean? = null,
    val agentInputTurnId: String? = null,
)

@Serializable
data class ConversationListSnapshot(
    val conversations: List<ConversationSummary> = emptyList(),
    val lastEventId: String = "0",
    val scheduledTasksEnabled: Boolean? = null,
    val exportFormats: List<String>? = null,
    val projects: List<CloudProject> = emptyList(),
)

@Serializable
data class ModelThinkingSpec(
    val modes: List<String>? = null,
    val efforts: List<String> = emptyList(),
)

@Serializable
data class ChatModel(
    val id: String,
    val name: String,
    val providerName: String,
    val contextWindow: Int? = null,
    val outputReserve: Int? = null,
    val tokenizer: String? = null,
    val thinking: ModelThinkingSpec? = null,
    val billingQuote: BillingQuote? = null,
    val vision: Boolean? = null,
)

@Serializable
data class ModelsResponse(
    val models: List<ChatModel> = emptyList(),
)

@Serializable
data class SkillsResponse(
    val skills: List<Skill> = emptyList(),
)

@Serializable
data class EnqueueTurnRequest(
    val content: String? = null,
    val modelId: String,
    val billingQuoteVersion: String? = null,
    val skillId: String? = null,
    val export: ExportRequest? = null,
    val clarificationReply: ClarificationReply? = null,
    val transformConfirm: TransformConfirm? = null,
    val thinkingMode: String? = null,
    val thinkingEffort: String? = null,
    val attachmentIds: List<String> = emptyList(),
    val retryOf: String? = null,
    val followUpFromMessageId: String? = null,
    val mcpMode: String? = null,
    val mcpConnectionIds: List<String>? = null,
    val mcpConfirmationReply: McpConfirmationReply? = null,
    val projectId: String? = null,
    val timeZone: String? = null,
)

@Serializable
data class EnqueueTurnResponse(
    val id: String? = null,
)

@Serializable
data class UpdateConversationRequest(
    val title: String? = null,
    val pinned: Boolean? = null,
    val archived: Boolean? = null,
)

@Serializable
data class TitleSuggestionResponse(
    val title: String,
)

@Serializable
data class AnnouncementItem(
    val id: String,
    val title: String,
    val body: String,
    val startsAt: String,
    val endsAt: String? = null,
    val readAt: String? = null,
)

@Serializable
data class AnnouncementPage(
    val items: List<AnnouncementItem> = emptyList(),
    val nextCursor: String? = null,
)

@Serializable
data class BillingUpdateEvent(
    val id: String,
    val turnId: String? = null,
    val answerCallId: String? = null,
    val agentTurn: Boolean? = null,
    val agentReport: Boolean? = null,
)

@Serializable
data class SseErrorPayload(
    val code: String = "",
    val message: String = "",
)

val ExportFormatLabels: Map<String, String> = mapOf(
    "markdown" to "Markdown",
    "docx" to "Word",
    "pdf" to "PDF",
    "xlsx" to "Excel",
)

enum class SseEventType(val wireName: String) {
    CONVERSATION_CREATED("conversation.created"),
    CONVERSATION_UPDATED("conversation.updated"),
    PROJECT_UPDATED("project.updated"),
    CONVERSATION_TASK_RESULT_ADDED("conversation.task_result_added"),
    CONVERSATION_RESULT_READ("conversation.result_read"),
    CONVERSATION_FILES_CHANGED("conversation.files.changed"),
    TURN_QUEUED("turn.queued"),
    TURN_STARTED("turn.started"),
    TURN_SKILL("turn.skill"),
    TURN_CONTEXT("turn.context"),
    TURN_STEP("turn.step"),
    TURN_AGENT("turn.agent"),
    TURN_AGENT_CONFIRMATION("turn.agent.confirmation"),
    TURN_AGENT_INPUTS("turn.agent.inputs"),
    TURN_AGENT_INSTRUCTION("turn.agent.instruction"),
    MESSAGE_DELTA("message.delta"),
    MESSAGE_ANSWER_REPLACED("message.answer_replaced"),
    MESSAGE_WEB("message.web"),
    MESSAGE_ATTACHMENT_REMOVED("message.attachment_removed"),
    EMAIL_DRAFT_UPDATED("email.draft.updated"),
    MESSAGE_FOLLOW_UP_QUESTIONS("message.follow_up_questions"),
    TURN_COMPLETED("turn.completed"),
    TURN_FAILED("turn.failed"),
    BILLING_UPDATED("billing.updated"),
    ERROR("error"),
    ;

    companion object {
        fun fromWireName(name: String): SseEventType? = entries.firstOrNull { it.wireName == name }
    }
}
