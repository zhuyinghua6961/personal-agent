package com.personalagent.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement

private val mailboxJson = Json {
    ignoreUnknownKeys = true
    isLenient = true
}

@Serializable
data class MailboxPreset(
    val id: String,
    val name: String,
    val imapHost: String = "",
    val imapPort: Int = 993,
    val imapEncryption: String = "tls",
    val smtpHost: String = "",
    val smtpPort: Int = 465,
    val smtpEncryption: String = "tls",
    val authHint: String = "",
    val custom: Boolean = false,
)

@Serializable
data class AccountMailbox(
    val id: String,
    val label: String,
    val email: String,
    val provider: String = "custom",
    val imapHost: String = "",
    val imapPort: Int = 993,
    val imapEncryption: String = "tls",
    val smtpHost: String = "",
    val smtpPort: Int = 465,
    val smtpEncryption: String = "tls",
    val username: String = "",
    val hasSecret: Boolean = true,
    val isDefault: Boolean = false,
    val enabled: Boolean = true,
    val lastVerifiedAt: String? = null,
    val lastVerifyStatus: String = "unverified",
    val lastVerifyErrorCode: String? = null,
    val revision: Long = 1L,
)

@Serializable
data class MailboxListResponse(
    val mailboxes: List<AccountMailbox> = emptyList(),
    val presets: List<MailboxPreset> = emptyList(),
)

@Serializable
data class MailboxVerifyResult(
    val ok: Boolean = false,
    val imapOk: Boolean = false,
    val smtpOk: Boolean = false,
    val errorCode: String? = null,
    val errorMessage: String? = null,
)

@Serializable
data class MailboxMutationResponse(
    val mailbox: AccountMailbox,
    val verify: MailboxVerifyResult? = null,
)

@Serializable
data class CreateMailboxRequest(
    val label: String,
    val email: String,
    val provider: String,
    val imapHost: String,
    val imapPort: Int,
    val imapEncryption: String,
    val smtpHost: String,
    val smtpPort: Int,
    val smtpEncryption: String,
    val username: String,
    val password: String,
    val isDefault: Boolean? = null,
    val enabled: Boolean? = null,
)

@Serializable
data class TestMailboxDraftRequest(
    val label: String? = null,
    val email: String,
    val provider: String,
    val imapHost: String,
    val imapPort: Int,
    val imapEncryption: String,
    val smtpHost: String,
    val smtpPort: Int,
    val smtpEncryption: String,
    val username: String,
    val password: String,
)

@Serializable
data class UpdateMailboxRequest(
    val revision: Long,
    val label: String? = null,
    val email: String? = null,
    val provider: String? = null,
    val imapHost: String? = null,
    val imapPort: Int? = null,
    val imapEncryption: String? = null,
    val smtpHost: String? = null,
    val smtpPort: Int? = null,
    val smtpEncryption: String? = null,
    val username: String? = null,
    val password: String? = null,
    val isDefault: Boolean? = null,
    val enabled: Boolean? = null,
)

@Serializable
data class EmailAttachmentSourceMeta(
    val mailboxId: String? = null,
    val mailboxLabel: String? = null,
    val mailboxEmail: String? = null,
    val folder: String? = null,
    val emailUid: Long? = null,
    val emailSubject: String? = null,
    val emailFrom: String? = null,
    val emailDate: String? = null,
)

@Serializable
data class EmailAttachmentFile(
    val id: String,
    val name: String,
    val size: Long = 0L,
    val contentType: String = "",
    val previewable: Boolean? = null,
    val sourceKind: String? = null,
    val sourceMeta: EmailAttachmentSourceMeta? = null,
)

@Serializable
data class EmailDraftAttachment(
    val id: String,
    val name: String,
    val size: Long = 0L,
    val sourceKind: String? = null,
)

@Serializable
data class EmailDraftMailboxOption(
    val id: String,
    val label: String,
    val email: String,
)

@Serializable
data class EmailComposeDraft(
    val mode: String = "compose",
    val mailboxId: String = "",
    val mailboxLabel: String? = null,
    val fromEmail: String? = null,
    val to: List<String> = emptyList(),
    val cc: List<String> = emptyList(),
    val bcc: List<String> = emptyList(),
    val subject: String = "",
    val body: String = "",
    val sourceSubject: String? = null,
    val sourceFrom: String? = null,
    val attachments: List<EmailDraftAttachment> = emptyList(),
    val availableAttachments: List<EmailDraftAttachment> = emptyList(),
    val availableMailboxes: List<EmailDraftMailboxOption> = emptyList(),
    val maxAttachmentMB: Int = 20,
)

@Serializable
data class EmailOrganizeItem(
    val uid: Long,
    val subject: String = "",
    val from: String = "",
    val date: String = "",
    val seen: Boolean = false,
)

@Serializable
data class EmailOrganizeDraft(
    val action: String = "mark_read",
    val mailboxId: String = "",
    val mailboxLabel: String? = null,
    val mailboxEmail: String? = null,
    val folder: String = "INBOX",
    val targetFolder: String? = null,
    val permanent: Boolean = false,
    val items: List<EmailOrganizeItem> = emptyList(),
    val selectedUids: List<Long> = emptyList(),
)

@Serializable
data class EmailActionDraft(
    val draftId: String,
    val conversationId: String? = null,
    val kind: String = "compose",
    val status: String = "pending",
    val mailboxId: String? = null,
    val draft: JsonObject? = null,
    val final: JsonObject? = null,
    val result: JsonObject? = null,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val executedAt: String? = null,
) {
    fun originalCompose(): EmailComposeDraft? =
        draft?.let { runCatching { mailboxJson.decodeFromJsonElement<EmailComposeDraft>(it) }.getOrNull() }

    fun effectiveCompose(): EmailComposeDraft? =
        (final ?: draft)?.let { runCatching { mailboxJson.decodeFromJsonElement<EmailComposeDraft>(it) }.getOrNull() }

    fun originalOrganize(): EmailOrganizeDraft? =
        draft?.let { runCatching { mailboxJson.decodeFromJsonElement<EmailOrganizeDraft>(it) }.getOrNull() }

    fun effectiveOrganize(): EmailOrganizeDraft? =
        (final ?: draft)?.let { runCatching { mailboxJson.decodeFromJsonElement<EmailOrganizeDraft>(it) }.getOrNull() }
}

@Serializable
data class ConfirmComposeEmailDraftRequest(
    val mailboxId: String,
    val to: List<String>,
    val cc: List<String>,
    val bcc: List<String>,
    val subject: String,
    val body: String,
    val attachmentIds: List<String>,
)

@Serializable
data class ConfirmOrganizeEmailDraftRequest(
    val selectedUids: List<Long>,
)

@Serializable
data class EmailDraftMutationResponse(
    val draft: EmailActionDraft,
    val error: TurnError? = null,
)

@Serializable
data class EmailDraftUpdatedEvent(
    val conversationId: String,
    val turnId: String = "",
    val draft: EmailActionDraft,
)
