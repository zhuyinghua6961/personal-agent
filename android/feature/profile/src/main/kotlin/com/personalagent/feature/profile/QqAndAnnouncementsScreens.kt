package com.personalagent.feature.profile

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPasswordField
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AnnouncementItem
import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.PutQqBindingRequest
import com.personalagent.core.model.QqSessionHistory
import com.personalagent.core.model.QqSessionListResponse
import com.personalagent.core.model.QqSessionSummary
import com.personalagent.core.model.QqSettingsState
import com.personalagent.core.network.ProfileAndImRepository
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val QQ_STATUS_LABELS = mapOf(
    "paused" to "已暂停",
    "connecting" to "连接中",
    "connected" to "已连接",
)

private val LOCAL_TIME_FMT: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm").withZone(ZoneId.systemDefault())

private fun formatLocalTime(iso: String?): String {
    if (iso.isNullOrBlank()) return ""
    return runCatching { LOCAL_TIME_FMT.format(Instant.parse(iso)) }
        .recoverCatching { LOCAL_TIME_FMT.format(OffsetDateTime.parse(iso).toInstant()) }
        .getOrDefault(iso)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun QqSettingsSheet(
    models: List<ChatModel>,
    profileRepository: ProfileAndImRepository,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var settings by remember { mutableStateOf<QqSettingsState?>(null) }
    var appId by remember { mutableStateOf("") }
    var secret by remember { mutableStateOf("") }
    var modelId by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    suspend fun loadSettings() {
        busy = true
        error = null
        profileRepository.getQqSettings()
            .onSuccess { latest ->
                settings = latest
                appId = latest.binding?.appId.orEmpty()
                modelId = latest.binding?.modelId?.takeIf { it.isNotBlank() } ?: models.firstOrNull()?.id.orEmpty()
            }
            .onFailure { error = it.message ?: "无法读取 QQ 设置，请重试。" }
        busy = false
    }

    LaunchedEffect(Unit) { loadSettings() }

    val binding = settings?.binding
    LaunchedEffect(binding?.id, binding?.revision, binding?.enabled, busy) {
        if (busy || binding?.enabled != true) return@LaunchedEffect
        while (true) {
            delay(4_000L)
            profileRepository.getQqSettings().onSuccess { latest ->
                if (latest.binding?.id == binding.id && latest.binding?.revision == binding.revision) {
                    settings = latest
                }
            }
        }
    }

    fun applyChange(block: suspend () -> Result<QqSettingsState>) {
        if (busy) return
        scope.launch {
            busy = true
            error = null
            block()
                .onSuccess { latest ->
                    settings = latest
                    appId = latest.binding?.appId.orEmpty()
                    modelId = latest.binding?.modelId?.takeIf { it.isNotBlank() } ?: models.firstOrNull()?.id.orEmpty()
                    secret = ""
                    confirmDelete = false
                }
                .onFailure { error = it.message ?: "保存 QQ 设置失败，请重试。" }
            busy = false
        }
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
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(text = "IM 接入", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                IconButton(onClick = { if (!busy) onDismiss() }, enabled = !busy) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭 IM 接入",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            error?.let { PaBanner(text = it, tone = BannerTone.Error) }

            val current = settings
            when {
                current == null && busy -> Text(
                    text = "正在读取 QQ 设置…",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
                current == null -> PaSecondaryButton(text = "重试", onClick = { scope.launch { loadSettings() } })
                !current.available -> Text(
                    text = "当前部署尚未启用 QQ 接入。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.secondary,
                )
                else -> {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 460.dp)
                            .verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(text = "QQ 机器人", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold, color = colors.ink)
                                Box(
                                    modifier = Modifier
                                        .clip(PaShapeTokens.pill)
                                        .background(colors.rail)
                                        .border(1.dp, colors.divider, PaShapeTokens.pill)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    Text(
                                        text = binding?.let { QQ_STATUS_LABELS[it.status] ?: it.status } ?: "未绑定",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = if (binding?.status == "connected") colors.success else colors.secondary,
                                    )
                                }
                            }
                            Text(
                                text = "在 QQ 开放平台找到机器人凭据，并将事件接收方式设为 WebSocket。",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        }

                        PaTextField(
                            label = "AppID",
                            value = appId,
                            onValueChange = { if (it.all { ch -> ch.isDigit() } && it.length <= 40) appId = it },
                            readOnly = binding != null,
                            enabled = !busy && !confirmDelete,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        )

                        PaPasswordField(
                            label = "AppSecret",
                            value = secret,
                            onValueChange = { if (it.length <= 256) secret = it },
                            supportingText = if (binding != null) "已配置。填写新值可更新凭据。" else null,
                            enabled = !busy && !confirmDelete,
                        )

                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(text = "回复模型", style = MaterialTheme.typography.labelMedium, color = colors.secondary)
                            Row(
                                modifier = Modifier.horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                models.forEach { m ->
                                    val active = m.id == modelId
                                    Box(
                                        modifier = Modifier
                                            .clip(PaShapeTokens.pill)
                                            .background(if (active) colors.accent else colors.rail)
                                            .border(
                                                1.dp,
                                                if (active) colors.accent else colors.controlBorder,
                                                PaShapeTokens.pill,
                                            )
                                            .clickable(enabled = !busy && !confirmDelete) { modelId = m.id }
                                            .padding(horizontal = 11.dp, vertical = 6.dp),
                                    ) {
                                        Text(
                                            text = "${m.name} · ${m.providerName}",
                                            style = MaterialTheme.typography.labelMedium,
                                            color = if (active) colors.onAccent else colors.ink,
                                        )
                                    }
                                }
                            }
                            if (binding != null && modelId != binding.modelId) {
                                Text(
                                    text = "更换模型会清除该机器人的本地记忆，并重新请求聊天成员授权。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.warning,
                                )
                            }
                        }

                        if (confirmDelete && binding != null) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(PaShapeTokens.panel)
                                    .background(colors.dangerSurface)
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = "解除绑定会停止机器人并删除它在本服务的会话和记忆。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.ink,
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    PaSecondaryButton(text = "取消", onClick = { confirmDelete = false }, enabled = !busy)
                                    PaPrimaryButton(
                                        text = "确认解除绑定",
                                        onClick = {
                                            applyChange {
                                                profileRepository.deleteQqBinding(binding.id, binding.revision)
                                            }
                                        },
                                        loading = busy,
                                    )
                                }
                            }
                        } else {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                if (binding != null) {
                                    PaSecondaryButton(
                                        text = if (binding.enabled) "暂停" else "启用",
                                        onClick = {
                                            applyChange {
                                                profileRepository.putQqBinding(
                                                    PutQqBindingRequest(
                                                        id = binding.id,
                                                        revision = binding.revision,
                                                        appId = binding.appId,
                                                        modelId = binding.modelId,
                                                        enabled = !binding.enabled,
                                                    ),
                                                )
                                            }
                                        },
                                        enabled = !busy,
                                    )
                                    Text(
                                        text = "解绑",
                                        style = MaterialTheme.typography.labelLarge,
                                        color = if (busy) colors.secondary else colors.danger,
                                        modifier = Modifier
                                            .clickable(enabled = !busy) { confirmDelete = true }
                                            .padding(horizontal = 6.dp, vertical = 6.dp),
                                    )
                                }
                                val canSubmit = !busy &&
                                    modelId.isNotBlank() &&
                                    appId.trim().isNotEmpty() &&
                                    if (binding != null) secret.trim().isNotEmpty() || modelId != binding.modelId else secret.trim().isNotEmpty()
                                PaPrimaryButton(
                                    text = if (binding != null) "保存设置" else "绑定 QQ 机器人",
                                    onClick = {
                                        applyChange {
                                            profileRepository.putQqBinding(
                                                PutQqBindingRequest(
                                                    appId = appId.trim(),
                                                    modelId = modelId,
                                                    enabled = binding?.enabled ?: true,
                                                    appSecret = secret.trim().takeIf { it.isNotEmpty() },
                                                    id = binding?.id,
                                                    revision = binding?.revision,
                                                ),
                                            )
                                        }
                                    },
                                    enabled = canSubmit,
                                    loading = busy,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
            }
            Spacer(modifier = Modifier.height(10.dp))
        }
    }
}

private fun qqSessionTitle(session: QqSessionSummary): String =
    (if (session.kind == "group") "QQ 群聊 " else "QQ 单聊 ") + session.id.take(8)

@Composable
fun QqSessionsScreen(
    profileRepository: ProfileAndImRepository,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    var list by remember { mutableStateOf<QqSessionListResponse?>(null) }
    var selected by remember { mutableStateOf<QqSessionSummary?>(null) }
    var history by remember { mutableStateOf<QqSessionHistory?>(null) }
    var listCursor by remember { mutableStateOf<String?>(null) }
    var messageCursor by remember { mutableStateOf<Long?>(null) }
    var revision by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }

    BackHandler(enabled = selected != null) {
        selected = null
        messageCursor = null
        history = null
    }

    LaunchedEffect(selected?.id, listCursor, messageCursor, revision) {
        busy = true
        error = null
        val active = selected
        if (active == null) {
            profileRepository.listQqSessions(after = listCursor)
                .onSuccess { list = it }
                .onFailure { error = it.message ?: "无法读取 QQ 会话。" }
        } else {
            history = null
            profileRepository.getQqSessionHistory(active.id, before = messageCursor)
                .onSuccess { history = it }
                .onFailure { error = it.message ?: "无法读取 QQ 会话记录。" }
        }
        busy = false
    }

    Column(modifier = modifier.fillMaxSize().background(colors.canvas)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(
                onClick = {
                    if (selected != null) {
                        selected = null
                        messageCursor = null
                        history = null
                    } else {
                        onBack()
                    }
                },
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = "返回",
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = selected?.let(::qqSessionTitle) ?: "QQ 会话",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            IconButton(
                onClick = {
                    messageCursor = null
                    revision++
                },
                enabled = !busy,
            ) {
                Icon(
                    imageVector = Icons.Outlined.Refresh,
                    contentDescription = "刷新",
                    tint = colors.secondary,
                    modifier = Modifier.size(19.dp),
                )
            }
        }
        HorizontalDivider(color = colors.divider)

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (busy) {
                item(key = "qq-loading") {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.ink)
                        Text(text = "正在读取 QQ 会话…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                    }
                }
            }
            if (error != null) {
                item(key = "qq-err") { PaBanner(text = error!!, tone = BannerTone.Error) }
            }
            if (!busy && error == null) {
                val activeSession = selected
                if (activeSession != null) {
                    val hist = history
                    if (hist != null) {
                        if (!hist.allowed) {
                            item(key = "qq-unauth") {
                                PaBanner(
                                    text = if (activeSession.kind == "group") {
                                        "参与机器人会话的群成员需同意网页查看。请在原群 @ 机器人并发送 /网页授权。"
                                    } else {
                                        "请在 QQ 单聊中发送 /网页授权，按提示同意后刷新。"
                                    },
                                    tone = BannerTone.Notice,
                                )
                            }
                        } else {
                            item(key = "qq-retention") {
                                Text(
                                    text = "显示服务保留的最近 7 天消息。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.secondary,
                                )
                            }
                            if (hist.older != null || messageCursor != null) {
                                item(key = "qq-paging") {
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        hist.older?.let { older ->
                                            PaSecondaryButton(text = "查看更早消息", onClick = { messageCursor = older })
                                        }
                                        if (messageCursor != null) {
                                            PaSecondaryButton(text = "返回最新消息", onClick = { messageCursor = null })
                                        }
                                    }
                                }
                            }
                            if (hist.messages.isEmpty()) {
                                item(key = "qq-empty-msgs") {
                                    Text(text = "暂无保留的消息。", style = MaterialTheme.typography.bodyMedium, color = colors.secondary)
                                }
                            } else {
                                items(hist.messages.asReversed(), key = { it.position }) { msg ->
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(PaShapeTokens.panel)
                                            .background(colors.rail)
                                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                                            .padding(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Text(
                                                text = msg.speaker,
                                                style = MaterialTheme.typography.labelMedium,
                                                fontWeight = FontWeight.SemiBold,
                                                color = colors.ink,
                                            )
                                            if (!msg.at.isNullOrBlank()) {
                                                Text(
                                                    text = formatLocalTime(msg.at),
                                                    style = MaterialTheme.typography.labelMedium,
                                                    color = colors.secondary,
                                                )
                                            }
                                        }
                                        Text(text = msg.text, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    val sessionList = list
                    if (sessionList != null) {
                        if (sessionList.sessions.isEmpty()) {
                            item(key = "qq-empty-list") {
                                Text(
                                    text = "暂无 QQ 会话。绑定机器人并在 QQ 中完成会话授权后，即可在这里查看。",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.secondary,
                                )
                            }
                        } else {
                            items(sessionList.sessions, key = { it.id }) { session ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(PaShapeTokens.panel)
                                        .background(colors.rail)
                                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                                        .clickable {
                                            selected = session
                                            messageCursor = null
                                        }
                                        .padding(14.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Outlined.Forum,
                                        contentDescription = null,
                                        tint = colors.ink,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = qqSessionTitle(session),
                                            style = MaterialTheme.typography.bodyMedium,
                                            fontWeight = FontWeight.Medium,
                                            color = colors.ink,
                                        )
                                        if (!session.updatedAt.isNullOrBlank()) {
                                            Text(
                                                text = "最近消息 ${formatLocalTime(session.updatedAt)}",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = colors.secondary,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        if (listCursor != null || !sessionList.next.isNullOrBlank()) {
                            item(key = "qq-list-paging") {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (listCursor != null) {
                                        PaSecondaryButton(text = "返回第一页", onClick = { listCursor = null })
                                    }
                                    sessionList.next?.takeIf { it.isNotBlank() }?.let { next ->
                                        PaSecondaryButton(text = "下一页", onClick = { listCursor = next })
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun AnnouncementsScreen(
    profileRepository: ProfileAndImRepository,
    onUnreadChanged: (Boolean) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()

    var items by remember { mutableStateOf<List<AnnouncementItem>>(emptyList()) }
    var cursor by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    var readingId by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }

    suspend fun load(after: String? = null) {
        loading = true
        error = null
        profileRepository.listAnnouncements(cursor = after)
            .onSuccess { page ->
                val merged = if (after != null) {
                    items + page.items.filter { incoming -> items.none { it.id == incoming.id } }
                } else {
                    page.items
                }
                items = merged
                cursor = page.nextCursor
                onUnreadChanged(merged.any { it.readAt == null })
            }
            .onFailure { error = it.message ?: "无法加载站内公告。" }
        loading = false
    }

    LaunchedEffect(Unit) { load() }

    Column(modifier = modifier.fillMaxSize().background(colors.canvas)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = "返回对话",
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = "站内公告",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = { scope.launch { load() } }, enabled = !loading) {
                Icon(
                    imageVector = Icons.Outlined.Refresh,
                    contentDescription = "刷新公告",
                    tint = colors.secondary,
                    modifier = Modifier.size(19.dp),
                )
            }
        }
        HorizontalDivider(color = colors.divider)

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (error != null) {
                item(key = "ann-error") { PaBanner(text = error!!, tone = BannerTone.Error) }
            }
            if (loading && items.isEmpty()) {
                item(key = "ann-loading") {
                    Text(text = "正在加载…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                }
            } else if (!loading && items.isEmpty()) {
                item(key = "ann-empty") {
                    Text(text = "暂无公告。", style = MaterialTheme.typography.bodyMedium, color = colors.secondary)
                }
            } else {
                items(items, key = { it.id }) { ann ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.Top,
                        ) {
                            Text(
                                text = ann.title,
                                style = MaterialTheme.typography.titleMedium,
                                color = colors.ink,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = formatLocalTime(ann.startsAt),
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.secondary,
                            )
                        }
                        Text(text = ann.body, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
                        if (!ann.readAt.isNullOrBlank()) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Outlined.Check,
                                    contentDescription = null,
                                    tint = colors.success,
                                    modifier = Modifier.size(15.dp),
                                )
                                Text(text = "已读", style = MaterialTheme.typography.labelMedium, color = colors.success)
                            }
                        } else {
                            PaSecondaryButton(
                                text = if (readingId == ann.id) "正在提交…" else "确认已读",
                                onClick = {
                                    if (readingId.isNotEmpty()) return@PaSecondaryButton
                                    scope.launch {
                                        readingId = ann.id
                                        profileRepository.markAnnouncementRead(ann.id)
                                            .onSuccess { readAt ->
                                                val updated = items.map { item ->
                                                    if (item.id == ann.id) item.copy(readAt = readAt) else item
                                                }
                                                items = updated
                                                onUnreadChanged(updated.any { it.readAt == null })
                                            }
                                            .onFailure { error = it.message ?: "标记已读失败。" }
                                        readingId = ""
                                    }
                                },
                                enabled = readingId.isEmpty(),
                            )
                        }
                    }
                }
                if (!cursor.isNullOrBlank()) {
                    item(key = "ann-more") {
                        PaSecondaryButton(
                            text = "加载更多",
                            onClick = { scope.launch { load(after = cursor) } },
                            enabled = !loading,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}
