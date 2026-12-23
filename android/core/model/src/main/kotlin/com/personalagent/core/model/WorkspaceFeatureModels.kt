package com.personalagent.core.model

import kotlinx.serialization.Serializable

// --- Billing & Wallet ---

@Serializable
data class WalletSnapshot(
    val currency: String = "",
    val available: String = "0",
    val reserved: String = "0",
    val expiring: String = "0",
)

@Serializable
data class LedgerEntry(
    val id: String,
    val kind: String,
    val amount: String,
    val createdAt: String,
)

@Serializable
data class LedgerPage(
    val items: List<LedgerEntry> = emptyList(),
    val nextCursor: String? = null,
)

@Serializable
data class RedeemCodeRequest(
    val code: String,
)

@Serializable
data class RedeemReceipt(
    val amount: String,
    val expiresAt: String? = null,
    val wallet: WalletSnapshot,
)

@Serializable
data class UsageBillItem(
    val id: String,
    val modelId: String,
    val channel: String = "",
    val state: String = "",
    val phase: String = "",
    val currency: String = "",
    val createdAt: String = "",
    val settledAt: String? = null,
    val charged: String = "0",
    val calculated: String? = null,
    val reversed: String = "0",
)

@Serializable
data class UsageSummary(
    val requests: Int = 0,
    val charged: String = "0",
    val reversed: String = "0",
)

@Serializable
data class UsageSeriesPoint(
    val key: String,
    val requests: Int = 0,
    val charged: String = "0",
    val reversed: String = "0",
)

@Serializable
data class UsageReport(
    val items: List<UsageBillItem> = emptyList(),
    val nextCursor: String? = null,
    val currency: String = "",
    val from: String = "",
    val to: String = "",
    val summary: UsageSummary = UsageSummary(),
    val series: List<UsageSeriesPoint> = emptyList(),
)

@Serializable
data class BillPriceRates(
    val input: String = "0",
    val cacheRead: String = "0",
    val cacheWrite: String = "0",
    val output: String = "0",
)

@Serializable
data class BillDetail(
    val id: String,
    val modelId: String = "",
    val upstreamModel: String = "",
    val channel: String = "",
    val state: String = "",
    val phase: String = "",
    val currency: String = "",
    val createdAt: String = "",
    val settledAt: String? = null,
    val charged: String = "0",
    val calculated: String? = null,
    val reversed: String = "0",
    val price: BillPriceRates = BillPriceRates(),
    val counts: List<Long>? = null,
    val subtotals: List<String>? = null,
    val rounding: String? = null,
    val platformCovered: String = "0",
    val conversationId: String? = null,
    val turnId: String? = null,
    val ledgerId: String? = null,
    val reversalId: String? = null,
    val reversedAt: String? = null,
)

@Serializable
data class TurnBillingItem(
    val id: String,
    val modelId: String = "",
    val state: String = "",
    val currency: String = "",
    val charged: String = "0",
    val reversed: String = "0",
    val agent: String? = null,
)

@Serializable
data class TurnBillingTotal(
    val currency: String = "",
    val charged: String = "0",
    val reversed: String = "0",
    val pending: Int = 0,
)

@Serializable
data class TurnBillingReport(
    val items: List<TurnBillingItem> = emptyList(),
    val totals: List<TurnBillingTotal> = emptyList(),
)

// --- Conversation Sharing ---

@Serializable
data class ShareCapabilities(
    val enabled: Boolean = false,
    val maxMessages: Int = 500,
    val maxFiles: Int = 20,
)

@Serializable
data class SharedFileItem(
    val index: Int,
    val name: String,
    val size: Long = 0L,
)

@Serializable
data class SharedMessageHtml(
    val role: String,
    val html: String = "",
)

@Serializable
data class SharedContent(
    val title: String = "",
    val messages: List<SharedMessageHtml> = emptyList(),
    val files: List<SharedFileItem> = emptyList(),
)

@Serializable
data class SharePreviewRequest(
    val title: String,
    val days: Int,
    val messageIds: List<String>,
    val fileIds: List<String>,
)

@Serializable
data class SharePreviewResponse(
    val content: SharedContent,
    val previewProof: String,
)

@Serializable
data class CreateShareRequest(
    val title: String,
    val days: Int,
    val messageIds: List<String>,
    val fileIds: List<String>,
    val previewProof: String,
    val idempotencyKey: String,
)

@Serializable
data class ShareRecord(
    val id: String,
    val title: String = "",
    val expiresAt: String = "",
    val messageCount: Int = 0,
    val fileCount: Int = 0,
    val status: String = "active",
    val url: String? = null,
)

@Serializable
data class ShareListResponse(
    val items: List<ShareRecord> = emptyList(),
    val nextCursor: String? = null,
)

// --- Skill Market ---

@Serializable
data class MarketSkill(
    val id: String,
    val version: String = "",
    val name: String,
    val description: String = "",
    val inputHint: String = "",
    val locked: Boolean = false,
    val state: String = "removed",
    val source: String = "community",
    val published: Boolean = false,
)

@Serializable
data class SkillMarketCatalog(
    val discover: List<MarketSkill> = emptyList(),
    val installed: List<MarketSkill> = emptyList(),
)

@Serializable
data class SkillActionRequest(
    val action: String,
)

// --- Scheduled Tasks ---

@Serializable
data class ScheduleCalendarTime(
    val day: Int? = null,
    val time: String = "08:00",
)

@Serializable
data class TaskSchedule(
    val type: String = "calendar",
    val timeZone: String = "UTC",
    val runAt: String? = null,
    val expression: String? = null,
    val anchorAt: String? = null,
    val intervalSeconds: Int? = null,
    val frequency: String? = null,
    val times: List<ScheduleCalendarTime>? = null,
)

@Serializable
data class ScheduledTask(
    val id: String,
    val name: String,
    val instruction: String,
    val modelId: String,
    val conversationId: String? = null,
    val schedule: TaskSchedule,
    val state: String = "active",
    val nextAt: String? = null,
    val revision: Int = 1,
)

@Serializable
data class ScheduledTaskListResponse(
    val tasks: List<ScheduledTask> = emptyList(),
)

@Serializable
data class ScheduledTaskRun(
    val id: String,
    val status: String = "",
    val trigger: String = "",
    val requestedAt: String = "",
    val scheduledAt: String? = null,
    val startedAt: String? = null,
    val finishedAt: String? = null,
    val errorCode: String? = null,
    val deliveryStatus: String? = null,
    val deliveryErrorCode: String? = null,
    val executionConversationId: String? = null,
    val turnId: String? = null,
    val destinationConversationId: String? = null,
    val assistantMessageId: String? = null,
)

@Serializable
data class ScheduledTaskRunListResponse(
    val runs: List<ScheduledTaskRun> = emptyList(),
    val nextCursor: String? = null,
)

@Serializable
data class SaveScheduledTaskRequest(
    val name: String,
    val instruction: String,
    val modelId: String,
    val schedule: TaskSchedule,
    val revision: Int? = null,
)

@Serializable
data class DraftScheduledTaskRequest(
    val description: String,
    val timeZone: String,
)

@Serializable
data class DraftScheduledTaskResponse(
    val name: String? = null,
    val instruction: String? = null,
    val schedule: TaskSchedule? = null,
    val clarification: String? = null,
)

@Serializable
data class SchedulePreviewResponse(
    val times: List<String> = emptyList(),
)

// --- Profile, Preferences, QQ IM & Announcements ---

@Serializable
data class UserProfile(
    val nickname: String = "",
    val avatarUrl: String = "",
)

@Serializable
data class UpdateNicknameRequest(
    val nickname: String,
)

@Serializable
data class UserPreferences(
    val formOfAddress: String = "",
    val responseStyle: String = "default",
    val replyLanguage: String = "follow",
)

@Serializable
data class PatchUserPreferencesRequest(
    val formOfAddress: String? = null,
    val responseStyle: String? = null,
    val replyLanguage: String? = null,
)

@Serializable
data class QqBinding(
    val id: String,
    val appId: String,
    val modelId: String,
    val enabled: Boolean = true,
    val revision: Int = 1,
    val status: String = "paused",
)

@Serializable
data class QqSettingsState(
    val available: Boolean = false,
    val binding: QqBinding? = null,
)

@Serializable
data class PutQqBindingRequest(
    val appId: String,
    val modelId: String,
    val enabled: Boolean,
    val appSecret: String? = null,
    val id: String? = null,
    val revision: Int? = null,
)

@Serializable
data class DeleteQqBindingRequest(
    val id: String,
    val revision: Int,
)

@Serializable
data class QqSessionSummary(
    val id: String,
    val kind: String = "direct",
    val updatedAt: String? = null,
)

@Serializable
data class QqSessionListResponse(
    val sessions: List<QqSessionSummary> = emptyList(),
    val next: String? = null,
)

@Serializable
data class QqSessionMessage(
    val position: Long,
    val speaker: String = "",
    val text: String = "",
    val at: String? = null,
)

@Serializable
data class QqSessionHistory(
    val allowed: Boolean = false,
    val messages: List<QqSessionMessage> = emptyList(),
    val older: Long? = null,
)

@Serializable
data class AnnouncementReadResponse(
    val readAt: String,
)
