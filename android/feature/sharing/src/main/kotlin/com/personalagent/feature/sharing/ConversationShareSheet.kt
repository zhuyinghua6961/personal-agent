package com.personalagent.feature.sharing

import android.content.Context
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.ConversationFile
import com.personalagent.core.model.ConversationSummary
import com.personalagent.core.model.CreateShareRequest
import com.personalagent.core.model.Message
import com.personalagent.core.model.ShareCapabilities
import com.personalagent.core.model.ShareListResponse
import com.personalagent.core.model.SharePreviewRequest
import com.personalagent.core.model.ShareRecord
import com.personalagent.core.model.SharedContent
import com.personalagent.core.network.DocumentRepository
import com.personalagent.core.network.SharingRepository
import com.personalagent.core.ui.FileTypeBadge
import com.personalagent.core.ui.filePresentation
import com.personalagent.core.ui.fileSizeLabel
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private enum class ShareView(val heading: String) {
    OPTIONS("分享会话"),
    PREVIEW("预览分享"),
    CREATED("分享链接"),
    MANAGE("管理分享"),
}

private enum class ShareRange(val label: String) {
    RECENT("最近 3 轮"),
    ALL("当前全部"),
    CUSTOM("自定义"),
}

private val SHARE_STATUS_LABELS = mapOf(
    "active" to "有效",
    "expired" to "已过期",
    "revoked" to "已撤销",
    "disabled" to "已停用",
)

private val SHARE_EXPIRY_FMT: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm").withZone(ZoneId.systemDefault())

private fun formatExpiry(iso: String): String = runCatching {
    SHARE_EXPIRY_FMT.format(Instant.parse(iso))
}.recoverCatching {
    SHARE_EXPIRY_FMT.format(OffsetDateTime.parse(iso).toInstant())
}.getOrDefault(iso)

private data class PreparedPreview(
    val content: SharedContent,
    val previewProof: String,
    val selection: SharePreviewRequest,
    val idempotencyKey: String,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationShareSheet(
    conversation: ConversationSummary,
    messages: List<Message>,
    sharingRepository: SharingRepository,
    documentRepository: DocumentRepository,
    onToast: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var view by remember(conversation.id) { mutableStateOf(ShareView.OPTIONS) }
    var capabilities by remember(conversation.id) { mutableStateOf<ShareCapabilities?>(null) }
    var capabilityError by remember(conversation.id) { mutableStateOf(false) }

    var title by remember(conversation.id) { mutableStateOf(conversation.title) }
    var days by remember(conversation.id) { mutableIntStateOf(7) }
    var range by remember(conversation.id) { mutableStateOf(ShareRange.RECENT) }
    var search by remember(conversation.id) { mutableStateOf("") }
    var customInitialized by remember(conversation.id) { mutableStateOf(false) }
    var selectedMessageIds by remember(conversation.id) { mutableStateOf<Set<String>>(emptySet()) }

    var includeFiles by remember(conversation.id) { mutableStateOf(false) }
    var files by remember(conversation.id) { mutableStateOf<List<ConversationFile>?>(null) }
    var filesLoading by remember(conversation.id) { mutableStateOf(false) }
    var fileError by remember(conversation.id) { mutableStateOf<String?>(null) }
    var selectedFileIds by remember(conversation.id) { mutableStateOf<Set<String>>(emptySet()) }

    var preview by remember(conversation.id) { mutableStateOf<PreparedPreview?>(null) }
    var created by remember(conversation.id) { mutableStateOf<ShareRecord?>(null) }
    var shares by remember(conversation.id) { mutableStateOf(ShareListResponse()) }
    var revokeId by remember(conversation.id) { mutableStateOf<String?>(null) }

    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(conversation.id) {
        sharingRepository.getCapabilities()
            .onSuccess {
                capabilities = it
                capabilityError = false
            }
            .onFailure { capabilityError = true }
    }

    val eligible = remember(messages) {
        messages.filter { it.role == "user" || (it.status == "completed" && it.content.trim().isNotEmpty()) }
    }
    val turnGroups = remember(eligible) {
        val map = linkedMapOf<String, MutableList<Message>>()
        for (m in eligible) {
            map.getOrPut(m.turnId) { mutableListOf() }.add(m)
        }
        map.entries.map { it.key to it.value.toList() }
    }
    val recentIds = remember(turnGroups) {
        turnGroups.takeLast(3).flatMap { (_, group) -> group.map { it.id } }.toSet()
    }
    val pickedMessages = remember(eligible, range, recentIds, selectedMessageIds) {
        eligible.filter { msg ->
            when (range) {
                ShareRange.ALL -> true
                ShareRange.RECENT -> msg.id in recentIds
                ShareRange.CUSTOM -> msg.id in selectedMessageIds
            }
        }
    }
    val pickedFiles = remember(includeFiles, files, selectedFileIds) {
        if (!includeFiles) emptyList() else files.orEmpty().filter { it.id in selectedFileIds }
    }
    val maxMessages = capabilities?.maxMessages ?: 500
    val maxFiles = capabilities?.maxFiles ?: 20
    val oversized = pickedMessages.size > maxMessages || pickedFiles.size > maxFiles

    suspend fun loadFiles() {
        if (filesLoading) return
        filesLoading = true
        fileError = null
        documentRepository.listFiles(conversation.id)
            .onSuccess { files = it }
            .onFailure { fileError = it.message ?: "无法加载文件列表。" }
        filesLoading = false
    }

    suspend fun loadShares(cursor: String? = null, revokeTargetId: String? = null) {
        if (busy) return
        busy = true
        error = null
        if (revokeTargetId != null) {
            sharingRepository.revokeShare(conversation.id, revokeTargetId)
                .onFailure { err ->
                    error = err.message ?: "撤销分享失败，请重试。"
                    busy = false
                    return
                }
        }
        sharingRepository.listShares(conversation.id, cursor)
            .onSuccess { res ->
                shares = if (cursor != null) {
                    res.copy(items = shares.items + res.items)
                } else {
                    res
                }
                if (revokeTargetId != null) {
                    revokeId = null
                    notice = "已撤销分享。"
                }
            }
            .onFailure { err -> error = err.message ?: "无法加载分享列表。" }
        busy = false
    }

    fun copyText(value: String, feedback: String) {
        clipboard.setText(AnnotatedString(value))
        notice = feedback
        onToast(feedback)
    }

    ModalBottomSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        sheetState = sheetState,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = view.heading,
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                IconButton(onClick = { if (!busy) onDismiss() }, enabled = !busy) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.control)
                    .clickable { copyText(conversation.id, "会话 ID 已复制。") }
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "sessionID：${conversation.id}",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = colors.secondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Icon(
                    imageVector = Icons.Outlined.ContentCopy,
                    contentDescription = "复制会话 ID",
                    tint = colors.secondary,
                    modifier = Modifier.size(15.dp),
                )
            }

            HorizontalDivider(color = colors.divider)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 200.dp, max = 440.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                when (view) {
                    ShareView.OPTIONS -> {
                        val caps = capabilities
                        when {
                            capabilityError -> Text(
                                text = "无法加载分享设置，请关闭后重试。",
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.danger,
                            )
                            caps == null -> Text(
                                text = "正在检查分享设置…",
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.secondary,
                            )
                            !caps.enabled -> Text(
                                text = "会话分享当前未启用。",
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.secondary,
                            )
                            else -> {
                                Text(
                                    text = "任何持有链接的人都可以查看。请检查标题和正文是否含有敏感内容。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.secondary,
                                )
                                PaTextField(
                                    label = "分享标题",
                                    value = title,
                                    onValueChange = { if (it.length <= 200) title = it },
                                    enabled = !busy,
                                )
                                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(text = "有效期", style = MaterialTheme.typography.labelMedium, color = colors.secondary)
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        listOf(1 to "1 天", 7 to "7 天", 30 to "30 天").forEach { (d, label) ->
                                            val active = days == d
                                            Box(
                                                modifier = Modifier
                                                    .clip(PaShapeTokens.pill)
                                                    .background(if (active) colors.accent else colors.rail)
                                                    .border(
                                                        1.dp,
                                                        if (active) colors.accent else colors.controlBorder,
                                                        PaShapeTokens.pill,
                                                    )
                                                    .clickable(enabled = !busy) { days = d }
                                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                                            ) {
                                                Text(
                                                    text = label,
                                                    style = MaterialTheme.typography.labelMedium,
                                                    color = if (active) colors.onAccent else colors.ink,
                                                )
                                            }
                                        }
                                    }
                                }

                                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(text = "聊天记录", style = MaterialTheme.typography.labelMedium, color = colors.secondary)
                                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                        ShareRange.entries.forEach { option ->
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                modifier = Modifier.clickable(enabled = !busy) {
                                                    if (option == ShareRange.CUSTOM && !customInitialized) {
                                                        customInitialized = true
                                                        selectedMessageIds = pickedMessages.map { it.id }.toSet()
                                                    }
                                                    range = option
                                                },
                                            ) {
                                                RadioButton(
                                                    selected = range == option,
                                                    onClick = null,
                                                    colors = RadioButtonDefaults.colors(selectedColor = colors.ink),
                                                    modifier = Modifier.size(18.dp),
                                                )
                                                Spacer(modifier = Modifier.width(4.dp))
                                                Text(text = option.label, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                                            }
                                        }
                                    }

                                    if (range == ShareRange.CUSTOM) {
                                        PaTextField(
                                            label = "",
                                            value = search,
                                            onValueChange = { search = it },
                                            placeholder = "搜索消息…",
                                            enabled = !busy,
                                        )
                                        val term = search.trim().lowercase(Locale.ROOT)
                                        val matchingMessages = eligible.filter { msg ->
                                            term.isEmpty() || msg.content.lowercase(Locale.ROOT).contains(term)
                                        }
                                        if (matchingMessages.isEmpty()) {
                                            Text(text = "没有符合条件的消息。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                                        } else {
                                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                                matchingMessages.forEach { msg ->
                                                    val checked = msg.id in selectedMessageIds
                                                    Row(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .clip(PaShapeTokens.control)
                                                            .background(colors.rail)
                                                            .clickable(enabled = !busy) {
                                                                selectedMessageIds = if (checked) {
                                                                    selectedMessageIds - msg.id
                                                                } else {
                                                                    selectedMessageIds + msg.id
                                                                }
                                                            }
                                                            .padding(horizontal = 8.dp, vertical = 6.dp),
                                                        verticalAlignment = Alignment.Top,
                                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    ) {
                                                        Checkbox(
                                                            checked = checked,
                                                            onCheckedChange = null,
                                                            colors = CheckboxDefaults.colors(checkedColor = colors.ink),
                                                            modifier = Modifier.size(18.dp),
                                                        )
                                                        Text(
                                                            text = "${if (msg.role == "assistant") "助手" else "用户"}：${msg.content.trim().ifBlank { "附件消息" }}",
                                                            style = MaterialTheme.typography.bodySmall,
                                                            color = colors.ink,
                                                            maxLines = 2,
                                                            overflow = TextOverflow.Ellipsis,
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    if (eligible.isEmpty()) {
                                        Text(text = "会话暂无可分享的消息。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                                    }
                                }

                                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable(enabled = !busy) {
                                                val next = !includeFiles
                                                includeFiles = next
                                                if (next && files == null) {
                                                    scope.launch { loadFiles() }
                                                }
                                            },
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Checkbox(
                                            checked = includeFiles,
                                            onCheckedChange = null,
                                            colors = CheckboxDefaults.colors(checkedColor = colors.ink),
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Text(text = "分享所选文件", style = MaterialTheme.typography.bodyMedium, color = colors.ink)
                                    }
                                    if (includeFiles) {
                                        Text(
                                            text = "访客可以下载勾选的文件。正文引用的文字仍随消息分享。",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.secondary,
                                        )
                                        if (filesLoading) {
                                            Text(text = "正在加载文件…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                                        }
                                        fileError?.let { err ->
                                            PaBanner(text = err, tone = BannerTone.Error)
                                            PaSecondaryButton(text = "重试", onClick = { scope.launch { loadFiles() } })
                                        }
                                        val loadedFiles = files.orEmpty()
                                        if (!filesLoading && fileError == null && loadedFiles.isEmpty()) {
                                            Text(text = "此会话暂无文件。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                                        }
                                        loadedFiles.forEach { file ->
                                            val checked = file.id in selectedFileIds
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .clip(PaShapeTokens.control)
                                                    .background(colors.rail)
                                                    .clickable(enabled = !busy) {
                                                        selectedFileIds = if (checked) selectedFileIds - file.id else selectedFileIds + file.id
                                                    }
                                                    .padding(horizontal = 8.dp, vertical = 6.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                            ) {
                                                Checkbox(
                                                    checked = checked,
                                                    onCheckedChange = null,
                                                    colors = CheckboxDefaults.colors(checkedColor = colors.ink),
                                                    modifier = Modifier.size(18.dp),
                                                )
                                                Column(modifier = Modifier.weight(1f)) {
                                                    Text(
                                                        text = file.name,
                                                        style = MaterialTheme.typography.bodySmall,
                                                        color = colors.ink,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                    Text(
                                                        text = "${if (file.generated) "生成" else "上传"} · ${fileSizeLabel(file.size)}",
                                                        style = MaterialTheme.typography.labelMedium,
                                                        color = colors.secondary,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }

                                if (oversized) {
                                    PaBanner(text = "所选消息或文件超过单条链接的上限。", tone = BannerTone.Error)
                                }
                            }
                        }
                    }

                    ShareView.PREVIEW -> {
                        preview?.let { prepared ->
                            NativeSharedContentPreview(content = prepared.content)
                        }
                    }

                    ShareView.CREATED -> {
                        created?.let { record ->
                            val url = record.url
                            if (!url.isNullOrBlank()) {
                                PaTextField(
                                    label = "只读分享链接",
                                    value = url,
                                    onValueChange = {},
                                    readOnly = true,
                                )
                            } else {
                                Text(text = "此分享已不可用。", style = MaterialTheme.typography.bodyMedium, color = colors.secondary)
                            }
                            Text(
                                text = "有效期至 ${formatExpiry(record.expiresAt)}",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        }
                    }

                    ShareView.MANAGE -> {
                        if (!busy && shares.items.isEmpty()) {
                            Text(text = "暂无分享链接。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                        }
                        if (busy) {
                            Text(text = "正在处理…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                        }
                        shares.items.forEach { item ->
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(PaShapeTokens.panel)
                                    .background(colors.rail)
                                    .border(1.dp, colors.divider, PaShapeTokens.panel)
                                    .padding(10.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = item.title,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.ink,
                                )
                                Text(
                                    text = "${SHARE_STATUS_LABELS[item.status] ?: item.status} · ${item.messageCount} 条消息 · ${item.fileCount} 个文件 · ${formatExpiry(item.expiresAt)} 到期",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.secondary,
                                )
                                val url = item.url
                                if (!url.isNullOrBlank()) {
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        PaSecondaryButton(
                                            text = "复制链接",
                                            onClick = { copyText(url, "分享链接已复制。") },
                                            enabled = !busy,
                                        )
                                        PaSecondaryButton(
                                            text = "系统分享",
                                            onClick = { launchAndroidShareSheet(context, item.title, url) },
                                            enabled = !busy,
                                        )
                                        Text(
                                            text = "撤销",
                                            style = MaterialTheme.typography.labelLarge,
                                            color = colors.danger,
                                            modifier = Modifier
                                                .align(Alignment.CenterVertically)
                                                .clickable(enabled = !busy) { revokeId = item.id }
                                                .padding(horizontal = 6.dp, vertical = 4.dp),
                                        )
                                    }
                                }
                                if (revokeId == item.id) {
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(PaShapeTokens.control)
                                            .background(colors.dangerSurface)
                                            .padding(8.dp),
                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = "撤销后，访客无法再次打开链接或下载文件。访客已下载的副本仍由访客持有。",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.ink,
                                        )
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            PaSecondaryButton(text = "取消", onClick = { revokeId = null }, enabled = !busy)
                                            PaPrimaryButton(
                                                text = "确认撤销",
                                                onClick = { scope.launch { loadShares(revokeTargetId = item.id) } },
                                                enabled = !busy,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        if (!shares.nextCursor.isNullOrBlank()) {
                            PaSecondaryButton(
                                text = "加载更多",
                                onClick = { scope.launch { loadShares(cursor = shares.nextCursor) } },
                                enabled = !busy,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
            }

            error?.let { PaBanner(text = it, tone = BannerTone.Error) }
            notice?.let { PaBanner(text = it, tone = BannerTone.Notice) }

            HorizontalDivider(color = colors.divider)

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                when (view) {
                    ShareView.OPTIONS -> {
                        PaSecondaryButton(
                            text = "管理分享",
                            onClick = {
                                view = ShareView.MANAGE
                                error = null
                                notice = null
                                scope.launch { loadShares() }
                            },
                            enabled = !busy,
                        )
                        if (capabilities?.enabled == true) {
                            Text(
                                text = "${pickedMessages.size} 消息 · ${pickedFiles.size} 文件",
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.secondary,
                                modifier = Modifier.weight(1f),
                            )
                            PaPrimaryButton(
                                text = if (busy) "正在预览…" else "预览",
                                onClick = {
                                    if (busy || oversized || title.trim().isEmpty() || pickedMessages.isEmpty()) return@PaPrimaryButton
                                    val req = SharePreviewRequest(
                                        title = title.trim(),
                                        days = days,
                                        messageIds = pickedMessages.map { it.id },
                                        fileIds = pickedFiles.map { it.id },
                                    )
                                    scope.launch {
                                        busy = true
                                        error = null
                                        notice = null
                                        sharingRepository.previewShare(conversation.id, req)
                                            .onSuccess { res ->
                                                preview = PreparedPreview(
                                                    content = res.content,
                                                    previewProof = res.previewProof,
                                                    selection = req,
                                                    idempotencyKey = sharingRepository.nextIdempotencyKey(),
                                                )
                                                view = ShareView.PREVIEW
                                            }
                                            .onFailure { err -> error = err.message ?: "无法生成预览。" }
                                        busy = false
                                    }
                                },
                                enabled = !oversized &&
                                    title.trim().isNotEmpty() &&
                                    pickedMessages.isNotEmpty() &&
                                    (!includeFiles || (!filesLoading && fileError == null)),
                                loading = busy,
                            )
                        }
                    }

                    ShareView.PREVIEW -> {
                        PaSecondaryButton(
                            text = "返回编辑",
                            onClick = {
                                view = ShareView.OPTIONS
                                error = null
                            },
                            enabled = !busy,
                            modifier = Modifier.weight(1f),
                        )
                        PaPrimaryButton(
                            text = if (busy) "正在生成…" else "生成链接",
                            onClick = {
                                val current = preview ?: return@PaPrimaryButton
                                if (busy) return@PaPrimaryButton
                                scope.launch {
                                    busy = true
                                    error = null
                                    val req = CreateShareRequest(
                                        title = current.selection.title,
                                        days = current.selection.days,
                                        messageIds = current.selection.messageIds,
                                        fileIds = current.selection.fileIds,
                                        previewProof = current.previewProof,
                                        idempotencyKey = current.idempotencyKey,
                                    )
                                    sharingRepository.createShare(conversation.id, req)
                                        .onSuccess { record ->
                                            created = record
                                            view = ShareView.CREATED
                                            record.url?.takeIf { it.isNotBlank() }?.let {
                                                copyText(it, "分享链接已复制。")
                                            }
                                        }
                                        .onFailure { err ->
                                            if (err is ApiException && err.code == "SHARE_PREVIEW_CHANGED") {
                                                view = ShareView.OPTIONS
                                                if (includeFiles) loadFiles()
                                            }
                                            error = err.message ?: "生成分享链接失败，请重试。"
                                        }
                                    busy = false
                                }
                            },
                            loading = busy,
                            modifier = Modifier.weight(1f),
                        )
                    }

                    ShareView.CREATED -> {
                        PaSecondaryButton(
                            text = "管理分享",
                            onClick = {
                                view = ShareView.MANAGE
                                error = null
                                notice = null
                                scope.launch { loadShares() }
                            },
                        )
                        val shareUrl = created?.url
                        if (!shareUrl.isNullOrBlank()) {
                            PaSecondaryButton(
                                text = "复制链接",
                                onClick = { copyText(shareUrl, "分享链接已复制。") },
                            )
                            PaPrimaryButton(
                                text = "系统分享",
                                onClick = { launchAndroidShareSheet(context, created?.title.orEmpty(), shareUrl) },
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }

                    ShareView.MANAGE -> {
                        PaSecondaryButton(
                            text = "返回",
                            onClick = {
                                view = ShareView.OPTIONS
                                error = null
                                notice = null
                            },
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}

private fun launchAndroidShareSheet(context: Context, title: String, url: String) {
    val text = if (title.isNotBlank()) "$title\n$url" else url
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_SUBJECT, title)
        putExtra(Intent.EXTRA_TEXT, text)
    }
    runCatching {
        context.startActivity(Intent.createChooser(intent, "分享会话链接").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
}

@Composable
private fun NativeSharedContentPreview(content: SharedContent) {
    val colors = PaTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            text = content.title,
            style = MaterialTheme.typography.titleMedium,
            color = colors.ink,
        )
        content.messages.forEach { msg ->
            val blocks = remember(msg.html) { SafeHtmlParser.parse(msg.html) }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.panel)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.panel)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = if (msg.role == "assistant") "助手" else "用户",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.secondary,
                )
                blocks.forEach { block ->
                    RenderSafeHtmlBlock(block)
                }
            }
        }
        if (content.files.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "分享的文件",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.secondary,
                )
                content.files.forEach { file ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.control)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.control)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FileTypeBadge(presentation = filePresentation(file.name))
                        Text(
                            text = file.name,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = fileSizeLabel(file.size),
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.secondary,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun RenderSafeHtmlBlock(block: SafeHtmlBlock) {
    val colors = PaTheme.colors
    when (block) {
        is SafeHtmlBlock.Heading -> Text(
            text = block.text,
            style = MaterialTheme.typography.titleMedium,
            color = colors.ink,
        )
        is SafeHtmlBlock.Paragraph -> Text(
            text = block.text,
            style = MaterialTheme.typography.bodyMedium,
            color = colors.ink,
        )
        is SafeHtmlBlock.Quote -> Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PaShapeTokens.xs)
                .background(colors.surface)
                .border(1.dp, colors.divider, PaShapeTokens.xs)
                .padding(8.dp),
        ) {
            Text(text = block.text, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
        }
        is SafeHtmlBlock.CodeBlock -> Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PaShapeTokens.control)
                .background(colors.surface)
                .border(1.dp, colors.divider, PaShapeTokens.control)
                .horizontalScroll(rememberScrollState())
                .padding(10.dp),
        ) {
            Text(
                text = block.code,
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
                color = colors.ink,
                softWrap = false,
            )
        }
        is SafeHtmlBlock.ListBlock -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            block.items.forEachIndexed { idx, item ->
                Text(
                    text = if (block.ordered) "${idx + 1}. $item" else "• $item",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.ink,
                )
            }
        }
        is SafeHtmlBlock.Table -> {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.xs)
                    .background(colors.surface)
                    .border(1.dp, colors.divider, PaShapeTokens.xs)
                    .horizontalScroll(rememberScrollState()),
            ) {
                Column(modifier = Modifier.width(IntrinsicSize.Max)) {
                    if (block.headers.isNotEmpty()) {
                        Row(modifier = Modifier.background(colors.surfaceElevated)) {
                            block.headers.forEach { header ->
                                Box(modifier = Modifier.widthIn(min = 84.dp, max = 200.dp).padding(8.dp)) {
                                    Text(
                                        text = header,
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = colors.ink,
                                    )
                                }
                            }
                        }
                    }
                    block.rows.forEach { row ->
                        HorizontalDivider(color = colors.divider)
                        Row {
                            row.forEach { cell ->
                                Box(modifier = Modifier.widthIn(min = 84.dp, max = 200.dp).padding(8.dp)) {
                                    Text(text = cell, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                                }
                            }
                        }
                    }
                }
            }
        }
        SafeHtmlBlock.Rule -> HorizontalDivider(color = colors.divider)
    }
}
