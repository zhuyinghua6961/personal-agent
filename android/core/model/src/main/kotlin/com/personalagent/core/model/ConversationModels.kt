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
)

@Serializable
data class TurnError(
    val code: String,
    val message: String,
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
data class ContextBudget(
    val contextWindow: Int,
    val inputLimit: Int,
    val outputReserve: Int,
    val tokenizer: String,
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
)

@Serializable
data class BillingUpdateEvent(
    val id: String,
    val turnId: String? = null,
)

/**
 * Full 15-event SSE contract aligned with frontend/user/src/conversations.ts.
 * Concrete payload classes expand in Phase 3 as the chat reducer lands.
 */
enum class SseEventType(val wireName: String) {
    CONVERSATION_CREATED("conversation.created"),
    CONVERSATION_UPDATED("conversation.updated"),
    CONVERSATION_TASK_RESULT_ADDED("conversation.task_result_added"),
    CONVERSATION_RESULT_READ("conversation.result_read"),
    TURN_QUEUED("turn.queued"),
    TURN_STARTED("turn.started"),
    TURN_SKILL("turn.skill"),
    TURN_CONTEXT("turn.context"),
    TURN_STEP("turn.step"),
    MESSAGE_DELTA("message.delta"),
    MESSAGE_WEB("message.web"),
    MESSAGE_ATTACHMENT_REMOVED("message.attachment_removed"),
    TURN_COMPLETED("turn.completed"),
    TURN_FAILED("turn.failed"),
    BILLING_UPDATED("billing.updated"),
    ERROR("error"),
    ;

    companion object {
        fun fromWireName(name: String): SseEventType? = entries.firstOrNull { it.wireName == name }
    }
}
