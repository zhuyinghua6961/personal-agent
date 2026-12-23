package com.personalagent.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.MailOutline
import androidx.compose.material.icons.outlined.MarkEmailRead
import androidx.compose.material.icons.outlined.MarkEmailUnread
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ConfirmComposeEmailDraftRequest
import com.personalagent.core.model.EmailActionDraft
import com.personalagent.core.network.MailboxRepository
import com.personalagent.core.ui.fileSizeLabel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive

private val EMAIL_DRAFT_STATUS_LABELS = mapOf(
    "pending" to "待确认",
    "executing" to "执行中",
    "executed" to "已完成",
    "cancelled" to "已取消",
    "superseded" to "已替代",
    "failed" to "执行失败",
    "expired" to "已失效",
)

private fun parseEmailList(raw: String): List<String> =
    raw.split(Regex("[\\s,;，；]+"))
        .map { it.trim() }
        .filter { it.isNotEmpty() }

private fun sourceKindLabel(kind: String?): String = when (kind) {
    "email_attachment" -> "邮件附件"
    "generated" -> "生成文件"
    else -> "会话上传"
}

@Composable
fun EmailActionDraftCard(
    conversationId: String,
    draft: EmailActionDraft,
    mailboxRepository: MailboxRepository,
    onUpdated: (EmailActionDraft) -> Unit,
    onToast: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (draft.kind == "compose") {
        ComposeEmailDraftCard(
            conversationId = conversationId,
            draft = draft,
            mailboxRepository = mailboxRepository,
            onUpdated = onUpdated,
            onToast = onToast,
            modifier = modifier,
        )
    } else {
        OrganizeEmailDraftCard(
            conversationId = conversationId,
            draft = draft,
            mailboxRepository = mailboxRepository,
            onUpdated = onUpdated,
            onToast = onToast,
            modifier = modifier,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ComposeEmailDraftCard(
    conversationId: String,
    draft: EmailActionDraft,
    mailboxRepository: MailboxRepository,
    onUpdated: (EmailActionDraft) -> Unit,
    onToast: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val orig = remember(draft.draftId, draft.draft) { draft.originalCompose() }
    val source = remember(draft.draftId, draft.draft, draft.final) { draft.effectiveCompose() } ?: return
    val editable = draft.status == "pending" || draft.status == "failed"

    var mailboxId by remember(draft.draftId) { mutableStateOf(source.mailboxId.ifBlank { draft.mailboxId.orEmpty() }) }
    var toText by remember(draft.draftId) { mutableStateOf(source.to.joinToString(", ")) }
    var ccText by remember(draft.draftId) { mutableStateOf(source.cc.joinToString(", ")) }
    var bccText by remember(draft.draftId) { mutableStateOf(source.bcc.joinToString(", ")) }
    var showCcBcc by remember(draft.draftId) { mutableStateOf(source.cc.isNotEmpty() || source.bcc.isNotEmpty()) }
    var subject by remember(draft.draftId) { mutableStateOf(source.subject) }
    var body by remember(draft.draftId) { mutableStateOf(source.body) }
    var selectedAttachmentIds by remember(draft.draftId) { mutableStateOf(source.attachments.map { it.id }) }
    var busy by remember { mutableStateOf("") }
    var error by remember(draft.errorMessage) { mutableStateOf(draft.errorMessage) }

    val availableAttachments = orig?.availableAttachments?.takeIf { it.isNotEmpty() } ?: source.attachments
    val availableMailboxes = orig?.availableMailboxes.orEmpty()
    val maxMB = orig?.maxAttachmentMB ?: source.maxAttachmentMB
    val selectedAttachments = availableAttachments.filter { it.id in selectedAttachmentIds }
    val totalBytes = selectedAttachments.sumOf { it.size }
    val overLimit = totalBytes > maxMB.toLong() * 1024L * 1024L

    val modeLabel = when (source.mode) {
        "reply" -> "回复邮件"
        "forward" -> "转发邮件"
        else -> "发送新邮件"
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.surface)
            .border(1.dp, colors.controlBorder, PaShapeTokens.panel)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(imageVector = Icons.Outlined.MailOutline, contentDescription = null, tint = colors.ink, modifier = Modifier.size(18.dp))
            Text(text = modeLabel, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = colors.ink, modifier = Modifier.weight(1f))
            EmailDraftStatusPill(status = draft.status)
        }

        source.sourceSubject?.takeIf { it.isNotBlank() }?.let { refSubject ->
            Text(
                text = "关联原邮件：$refSubject${source.sourceFrom?.let { "（$it）" } ?: ""}",
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
            )
        }

        if (editable) {
            if (availableMailboxes.size > 1) {
                Text("发件邮箱", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, color = colors.ink)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    availableMailboxes.forEach { mb ->
                        val active = mb.id == mailboxId
                        Box(
                            modifier = Modifier
                                .clip(PaShapeTokens.pill)
                                .background(if (active) colors.accent else colors.rail)
                                .border(1.dp, if (active) colors.accent else colors.divider, PaShapeTokens.pill)
                                .clickable(enabled = busy.isEmpty()) { mailboxId = mb.id }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                        ) {
                            Text(
                                text = "${mb.label} (${mb.email})",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (active) colors.onAccent else colors.ink,
                            )
                        }
                    }
                }
            } else if (!source.fromEmail.isNullOrBlank()) {
                Text(
                    text = "发件邮箱：${source.mailboxLabel.orEmpty()} (${source.fromEmail})",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }

            PaTextField(
                label = "收件人（多个用逗号分隔）",
                value = toText,
                onValueChange = { toText = it },
                placeholder = "recipient@example.com",
                enabled = busy.isEmpty(),
            )

            if (!showCcBcc) {
                Text(
                    text = "+ 添加抄送 / 密送",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.accent,
                    modifier = Modifier.clickable(enabled = busy.isEmpty()) { showCcBcc = true }.padding(vertical = 2.dp),
                )
            } else {
                PaTextField(label = "抄送 (Cc)", value = ccText, onValueChange = { ccText = it }, placeholder = "可选", enabled = busy.isEmpty())
                PaTextField(label = "密送 (Bcc)", value = bccText, onValueChange = { bccText = it }, placeholder = "可选", enabled = busy.isEmpty())
            }

            PaTextField(label = "主题", value = subject, onValueChange = { subject = it }, placeholder = "请输入邮件主题", enabled = busy.isEmpty())
            PaTextField(label = "正文", value = body, onValueChange = { body = it }, singleLine = false, enabled = busy.isEmpty())

            if (availableAttachments.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.control)
                        .background(colors.rail)
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "会话附件（已选 ${selectedAttachments.size} 个 · ${fileSizeLabel(totalBytes)} / $maxMB MiB）",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.ink,
                    )
                    availableAttachments.forEach { att ->
                        val checked = att.id in selectedAttachmentIds
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = busy.isEmpty()) {
                                    selectedAttachmentIds = if (checked) selectedAttachmentIds - att.id else selectedAttachmentIds + att.id
                                },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Checkbox(
                                checked = checked,
                                onCheckedChange = {
                                    selectedAttachmentIds = if (checked) selectedAttachmentIds - att.id else selectedAttachmentIds + att.id
                                },
                                enabled = busy.isEmpty(),
                                colors = CheckboxDefaults.colors(checkedColor = colors.accent),
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(text = att.name, style = MaterialTheme.typography.bodySmall, color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(text = "${sourceKindLabel(att.sourceKind)} · ${fileSizeLabel(att.size)}", style = MaterialTheme.typography.labelSmall, color = colors.secondary)
                            }
                        }
                    }
                    if (overLimit) {
                        Text("已选附件总大小超过 $maxMB MiB 上限，请取消部分附件。", style = MaterialTheme.typography.bodySmall, color = colors.danger)
                    }
                }
            }

            error?.takeIf { it.isNotBlank() }?.let { PaBanner(text = it, tone = BannerTone.Error) }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                PaSecondaryButton(
                    text = if (busy == "cancel") "取消中…" else "取消",
                    enabled = busy.isEmpty(),
                    modifier = Modifier.weight(1f),
                    onClick = {
                        scope.launch {
                            busy = "cancel"
                            error = null
                            val targetConv = draft.conversationId?.takeIf { it.isNotBlank() } ?: conversationId
                            mailboxRepository.cancelDraft(targetConv, draft.draftId)
                                .onSuccess { res ->
                                    onUpdated(res.draft)
                                    onToast("已取消该邮件草稿")
                                }
                                .onFailure { err -> error = err.message ?: "取消失败" }
                            busy = ""
                        }
                    },
                )
                PaPrimaryButton(
                    text = if (draft.status == "failed") "重试发送" else "确认发送",
                    loading = busy == "confirm",
                    enabled = busy.isEmpty() && !overLimit,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        val toList = parseEmailList(toText)
                        if (toList.isEmpty()) {
                            error = "请至少填写一个收件人邮箱地址。"
                            return@PaPrimaryButton
                        }
                        if (subject.isBlank()) {
                            error = "请填写邮件主题。"
                            return@PaPrimaryButton
                        }
                        scope.launch {
                            busy = "confirm"
                            error = null
                            val targetConv = draft.conversationId?.takeIf { it.isNotBlank() } ?: conversationId
                            mailboxRepository.confirmComposeDraft(
                                conversationId = targetConv,
                                draftId = draft.draftId,
                                request = ConfirmComposeEmailDraftRequest(
                                    mailboxId = mailboxId,
                                    to = toList,
                                    cc = parseEmailList(ccText),
                                    bcc = parseEmailList(bccText),
                                    subject = subject.trim(),
                                    body = body,
                                    attachmentIds = selectedAttachmentIds,
                                ),
                            ).onSuccess { res ->
                                onUpdated(res.draft)
                                val resErr = res.error
                                if (resErr != null) {
                                    error = resErr.message
                                } else {
                                    onToast("邮件已发送")
                                }
                            }.onFailure { err ->
                                error = err.message ?: "发送失败，请重试。"
                            }
                            busy = ""
                        }
                    },
                )
            }
        } else {
            Text("发件人：${source.mailboxLabel.orEmpty()} (${source.fromEmail.orEmpty()})", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            Text("收件人：${source.to.joinToString("、")}", style = MaterialTheme.typography.bodySmall, color = colors.ink)
            if (source.cc.isNotEmpty()) {
                Text("抄送：${source.cc.joinToString("、")}", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            }
            Text("主题：${source.subject}", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, color = colors.ink)
            if (source.attachments.isNotEmpty()) {
                Text("附件：${source.attachments.joinToString("、") { it.name }}", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .background(colors.rail)
                    .padding(10.dp),
            ) {
                Text(text = source.body, style = MaterialTheme.typography.bodySmall, color = colors.ink)
            }
            val draftErr = draft.errorMessage
            if (draft.status == "executed") {
                PaBanner(text = "邮件已成功发送。", tone = BannerTone.Notice)
            } else if (!draftErr.isNullOrBlank()) {
                PaBanner(text = draftErr, tone = BannerTone.Error)
            }
        }
    }
}

@Composable
private fun OrganizeEmailDraftCard(
    conversationId: String,
    draft: EmailActionDraft,
    mailboxRepository: MailboxRepository,
    onUpdated: (EmailActionDraft) -> Unit,
    onToast: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val orig = remember(draft.draftId, draft.draft) { draft.originalOrganize() } ?: return
    val effective = remember(draft.draftId, draft.draft, draft.final) { draft.effectiveOrganize() } ?: orig
    val editable = draft.status == "pending" || draft.status == "failed"

    var selectedUids by remember(draft.draftId) {
        mutableStateOf(effective.selectedUids.ifEmpty { orig.items.map { it.uid } })
    }
    var busy by remember { mutableStateOf("") }
    var error by remember(draft.errorMessage) { mutableStateOf(draft.errorMessage) }

    val (actionLabel, confirmText, actionIcon, isDanger) = when (orig.action) {
        "mark_read" -> Quad("标记为已读", "确认标记已读", Icons.Outlined.MarkEmailRead, false)
        "mark_unread" -> Quad("标记为未读", "确认标记未读", Icons.Outlined.MarkEmailUnread, false)
        "archive" -> Quad("归档邮件", "确认归档", Icons.Outlined.Archive, false)
        "delete" -> Quad("删除邮件", "确认删除", Icons.Outlined.DeleteOutline, true)
        else -> Quad(orig.action, "确认执行", Icons.Outlined.MailOutline, false)
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.surface)
            .border(1.dp, if (isDanger) colors.danger.copy(alpha = 0.45f) else colors.controlBorder, PaShapeTokens.panel)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(imageVector = actionIcon, contentDescription = null, tint = if (isDanger) colors.danger else colors.ink, modifier = Modifier.size(18.dp))
            Text(
                text = buildString {
                    append(actionLabel)
                    if (orig.permanent) append("（彻底删除）")
                    else if (!orig.targetFolder.isNullOrBlank()) append(" → ${orig.targetFolder}")
                },
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            EmailDraftStatusPill(status = draft.status)
        }

        Text(
            text = "${orig.mailboxLabel.orEmpty()} (${orig.mailboxEmail.orEmpty()}) · ${orig.folder} · 共 ${orig.items.size} 封",
            style = MaterialTheme.typography.bodySmall,
            color = colors.secondary,
        )

        if (orig.permanent && editable) {
            PaBanner(text = "目标邮件已位于废纸篓或无废纸篓文件夹，确认后将彻底删除且无法恢复。", tone = BannerTone.Error)
        }

        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            orig.items.forEach { item ->
                val checked = item.uid in selectedUids
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.control)
                        .background(colors.rail)
                        .clickable(enabled = editable && busy.isEmpty()) {
                            selectedUids = if (checked) selectedUids - item.uid else selectedUids + item.uid
                        }
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (editable) {
                        Checkbox(
                            checked = checked,
                            onCheckedChange = {
                                selectedUids = if (checked) selectedUids - item.uid else selectedUids + item.uid
                            },
                            enabled = busy.isEmpty(),
                            colors = CheckboxDefaults.colors(checkedColor = colors.accent),
                        )
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = item.subject.ifBlank { "（无主题）" },
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = "${item.from} · ${item.date}",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.secondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        if (draft.status == "executed") {
            val succeeded = draft.result?.get("succeeded")?.jsonPrimitive?.intOrNull ?: selectedUids.size
            val failed = draft.result?.get("failed")?.jsonPrimitive?.intOrNull ?: 0
            PaBanner(
                text = "执行完成：成功 $succeeded 封" + if (failed > 0) "，失败 $failed 封。" else "。",
                tone = BannerTone.Notice,
            )
        }
        error?.takeIf { it.isNotBlank() }?.let { PaBanner(text = it, tone = BannerTone.Error) }

        if (editable) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                PaSecondaryButton(
                    text = if (busy == "cancel") "取消中…" else "取消",
                    enabled = busy.isEmpty(),
                    modifier = Modifier.weight(1f),
                    onClick = {
                        scope.launch {
                            busy = "cancel"
                            error = null
                            val targetConv = draft.conversationId?.takeIf { it.isNotBlank() } ?: conversationId
                            mailboxRepository.cancelDraft(targetConv, draft.draftId)
                                .onSuccess { res ->
                                    onUpdated(res.draft)
                                    onToast("已取消邮箱整理操作")
                                }
                                .onFailure { err -> error = err.message ?: "取消失败" }
                            busy = ""
                        }
                    },
                )
                PaPrimaryButton(
                    text = confirmText,
                    loading = busy == "confirm",
                    enabled = busy.isEmpty() && selectedUids.isNotEmpty(),
                    modifier = Modifier.weight(1f),
                    onClick = {
                        scope.launch {
                            busy = "confirm"
                            error = null
                            val targetConv = draft.conversationId?.takeIf { it.isNotBlank() } ?: conversationId
                            mailboxRepository.confirmOrganizeDraft(targetConv, draft.draftId, selectedUids)
                                .onSuccess { res ->
                                    onUpdated(res.draft)
                                    val resErr = res.error
                                    if (resErr != null) error = resErr.message
                                    else onToast("已完成「$actionLabel」")
                                }
                                .onFailure { err -> error = err.message ?: "执行失败，请重试。" }
                            busy = ""
                        }
                    },
                )
            }
        }
    }
}

private data class Quad<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)

@Composable
private fun EmailDraftStatusPill(status: String) {
    val colors = PaTheme.colors
    val bg = when (status) {
        "executed" -> colors.successSurface
        "failed" -> colors.dangerSurface
        else -> colors.rail
    }
    val fg = when (status) {
        "executed" -> colors.success
        "failed" -> colors.danger
        else -> colors.secondary
    }
    Box(
        modifier = Modifier
            .clip(PaShapeTokens.pill)
            .background(bg)
            .border(1.dp, colors.divider, PaShapeTokens.pill)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(
            text = EMAIL_DRAFT_STATUS_LABELS[status] ?: status,
            style = MaterialTheme.typography.labelSmall,
            color = fg,
        )
    }
}
