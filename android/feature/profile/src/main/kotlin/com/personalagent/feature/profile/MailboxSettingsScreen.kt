package com.personalagent.feature.profile

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.MailOutline
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaConfirmDialog
import com.personalagent.core.designsystem.components.PaPasswordField
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AccountMailbox
import com.personalagent.core.model.CreateMailboxRequest
import com.personalagent.core.model.MailboxPreset
import com.personalagent.core.model.MailboxVerifyResult
import com.personalagent.core.model.TestMailboxDraftRequest
import com.personalagent.core.model.UpdateMailboxRequest
import com.personalagent.core.network.MailboxRepository
import kotlinx.coroutines.launch

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MailboxSettingsScreen(
    mailboxRepository: MailboxRepository,
    onToast: (String) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()

    var mailboxes by remember { mutableStateOf<List<AccountMailbox>>(emptyList()) }
    var presets by remember { mutableStateOf<List<MailboxPreset>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var busyAction by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }

    var editingMode by remember { mutableStateOf(false) }
    var editingMailbox by remember { mutableStateOf<AccountMailbox?>(null) }
    var deleteCandidate by remember { mutableStateOf<AccountMailbox?>(null) }

    var provider by remember { mutableStateOf("qq") }
    var label by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var username by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var imapHost by remember { mutableStateOf("") }
    var imapPort by remember { mutableStateOf("993") }
    var imapEncryption by remember { mutableStateOf("tls") }
    var smtpHost by remember { mutableStateOf("") }
    var smtpPort by remember { mutableStateOf("465") }
    var smtpEncryption by remember { mutableStateOf("tls") }
    var isDefault by remember { mutableStateOf(false) }
    var verifyResult by remember { mutableStateOf<MailboxVerifyResult?>(null) }

    fun load() {
        scope.launch {
            loading = true
            error = null
            mailboxRepository.listMailboxes()
                .onSuccess { res ->
                    mailboxes = res.mailboxes
                    presets = res.presets
                }
                .onFailure { err ->
                    error = err.message ?: "无法读取邮箱列表，请重试。"
                }
            loading = false
        }
    }

    LaunchedEffect(Unit) { load() }

    fun applyPreset(presetId: String, available: List<MailboxPreset> = presets) {
        provider = presetId
        val preset = available.firstOrNull { it.id == presetId } ?: return
        if (!preset.custom) {
            imapHost = preset.imapHost
            imapPort = preset.imapPort.toString()
            imapEncryption = preset.imapEncryption
            smtpHost = preset.smtpHost
            smtpPort = preset.smtpPort.toString()
            smtpEncryption = preset.smtpEncryption
        } else {
            imapHost = ""
            imapPort = "993"
            imapEncryption = "tls"
            smtpHost = ""
            smtpPort = "465"
            smtpEncryption = "tls"
        }
        verifyResult = null
    }

    fun startCreate() {
        editingMailbox = null
        error = null
        notice = null
        verifyResult = null
        label = ""
        email = ""
        username = ""
        password = ""
        isDefault = mailboxes.isEmpty()
        applyPreset(presets.firstOrNull()?.id ?: "qq")
        editingMode = true
    }

    fun startEdit(item: AccountMailbox) {
        editingMailbox = item
        error = null
        notice = null
        verifyResult = null
        provider = item.provider
        label = item.label
        email = item.email
        username = item.username
        password = ""
        imapHost = item.imapHost
        imapPort = item.imapPort.toString()
        imapEncryption = item.imapEncryption
        smtpHost = item.smtpHost
        smtpPort = item.smtpPort.toString()
        smtpEncryption = item.smtpEncryption
        isDefault = item.isDefault
        editingMode = true
    }

    BackHandler(enabled = editingMode && busyAction.isEmpty()) {
        editingMode = false
        error = null
        notice = null
    }

    val activePreset = presets.firstOrNull { it.id == provider }
    val parsedImapPort = imapPort.trim().toIntOrNull()
    val parsedSmtpPort = smtpPort.trim().toIntOrNull()
    val formValid = email.isNotBlank() &&
        imapHost.isNotBlank() &&
        smtpHost.isNotBlank() &&
        parsedImapPort != null && parsedImapPort in 1..65535 &&
        parsedSmtpPort != null && parsedSmtpPort in 1..65535 &&
        (editingMailbox != null || password.isNotBlank())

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
                    if (busyAction.isNotEmpty()) return@IconButton
                    if (editingMode) {
                        editingMode = false
                        error = null
                        notice = null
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
                text = if (!editingMode) "邮箱管理" else if (editingMailbox == null) "添加授权邮箱" else "编辑授权邮箱",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            if (!editingMode) {
                IconButton(onClick = { if (!loading && busyAction.isEmpty()) load() }) {
                    Icon(
                        imageVector = Icons.Outlined.Refresh,
                        contentDescription = "刷新邮箱列表",
                        tint = colors.secondary,
                        modifier = Modifier.size(19.dp),
                    )
                }
                IconButton(onClick = { if (!loading && busyAction.isEmpty()) startCreate() }) {
                    Icon(
                        imageVector = Icons.Outlined.Add,
                        contentDescription = "添加邮箱",
                        tint = colors.ink,
                        modifier = Modifier.size(21.dp),
                    )
                }
            }
        }
        HorizontalDivider(color = colors.divider)

        if (!editingMode) {
            LazyColumn(
                modifier = Modifier.weight(1f).fillMaxWidth(),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                item(key = "intro") {
                    Text(
                        text = "授权个人邮箱后，对话和定时任务可通过内置「邮箱管理」技能拉取与总结邮件、读写附件、起草发送及整理收件箱（所有写操作均需确认）。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }

                error?.let { msg ->
                    item(key = "err") { PaBanner(text = msg, tone = BannerTone.Error) }
                }
                notice?.let { msg ->
                    item(key = "notice") { PaBanner(text = msg, tone = BannerTone.Notice) }
                }

                if (loading && mailboxes.isEmpty()) {
                    item(key = "loading") {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.ink)
                            Text("正在加载已授权邮箱…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                        }
                    }
                } else if (mailboxes.isEmpty()) {
                    item(key = "empty") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(PaShapeTokens.panel)
                                .background(colors.surface)
                                .border(1.dp, colors.divider, PaShapeTokens.panel)
                                .padding(20.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.MailOutline,
                                contentDescription = null,
                                tint = colors.secondary,
                                modifier = Modifier.size(30.dp),
                            )
                            Text("尚未添加个人授权邮箱", style = MaterialTheme.typography.bodyMedium, color = colors.secondary)
                            PaPrimaryButton(text = "添加授权邮箱", onClick = { startCreate() })
                        }
                    }
                } else {
                    items(mailboxes, key = { it.id }) { item ->
                        val presetName = presets.firstOrNull { it.id == item.provider }?.name ?: item.provider
                        val statusText = when {
                            !item.enabled -> "已停用"
                            item.lastVerifyStatus == "verified" -> "已授权"
                            item.lastVerifyStatus == "failed" -> "连接异常"
                            else -> "未验证"
                        }
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(PaShapeTokens.panel)
                                .background(colors.surface)
                                .border(1.dp, colors.divider, PaShapeTokens.panel)
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = item.label,
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = item.email,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.secondary,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (item.isDefault) {
                                    MailboxStatusChip(text = "默认", toneSuccess = true)
                                }
                                MailboxStatusChip(
                                    text = statusText,
                                    toneSuccess = item.enabled && item.lastVerifyStatus == "verified",
                                    toneDanger = item.enabled && item.lastVerifyStatus == "failed",
                                )
                            }

                            Text(
                                text = "$presetName · IMAP ${item.imapHost}:${item.imapPort} · SMTP ${item.smtpHost}:${item.smtpPort}",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )

                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                if (!item.isDefault && item.enabled) {
                                    PaSecondaryButton(
                                        text = "设为默认",
                                        enabled = busyAction.isEmpty(),
                                        onClick = {
                                            scope.launch {
                                                busyAction = "default:${item.id}"
                                                error = null
                                                mailboxRepository.updateMailbox(
                                                    item.id,
                                                    UpdateMailboxRequest(revision = item.revision, isDefault = true),
                                                ).onSuccess {
                                                    onToast("已将「${item.label}」设为默认邮箱")
                                                    load()
                                                }.onFailure { err ->
                                                    error = err.message ?: "设为默认失败"
                                                }
                                                busyAction = ""
                                            }
                                        },
                                    )
                                }
                                PaSecondaryButton(
                                    text = if (busyAction == "test:${item.id}") "测试中…" else "测试连接",
                                    enabled = busyAction.isEmpty(),
                                    onClick = {
                                        scope.launch {
                                            busyAction = "test:${item.id}"
                                            error = null
                                            notice = null
                                            mailboxRepository.testSavedMailbox(item.id)
                                                .onSuccess { res ->
                                                    mailboxes = mailboxes.map { if (it.id == res.mailbox.id) res.mailbox else it }
                                                    if (res.verify?.ok == true) {
                                                        onToast("「${item.label}」IMAP/SMTP 连接正常")
                                                    } else {
                                                        error = res.verify?.errorMessage ?: "连接测试失败"
                                                    }
                                                }
                                                .onFailure { err ->
                                                    error = err.message ?: "测试连接失败"
                                                }
                                            busyAction = ""
                                        }
                                    },
                                )
                                PaSecondaryButton(
                                    text = if (item.enabled) "停用" else "启用",
                                    enabled = busyAction.isEmpty(),
                                    onClick = {
                                        scope.launch {
                                            busyAction = "toggle:${item.id}"
                                            error = null
                                            mailboxRepository.updateMailbox(
                                                item.id,
                                                UpdateMailboxRequest(revision = item.revision, enabled = !item.enabled),
                                            ).onSuccess {
                                                onToast(if (item.enabled) "已停用「${item.label}」" else "已启用「${item.label}」")
                                                load()
                                            }.onFailure { err ->
                                                error = err.message ?: "更新状态失败"
                                            }
                                            busyAction = ""
                                        }
                                    },
                                )
                                PaSecondaryButton(
                                    text = "编辑",
                                    enabled = busyAction.isEmpty(),
                                    onClick = { startEdit(item) },
                                )
                                Text(
                                    text = "移除",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = if (busyAction.isEmpty()) colors.danger else colors.secondary,
                                    modifier = Modifier
                                        .clip(PaShapeTokens.control)
                                        .clickable(enabled = busyAction.isEmpty()) { deleteCandidate = item }
                                        .padding(horizontal = 10.dp, vertical = 10.dp),
                                )
                            }
                        }
                    }
                }
            }
        } else {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                error?.let { PaBanner(text = it, tone = BannerTone.Error) }
                notice?.let { PaBanner(text = it, tone = BannerTone.Notice) }

                Text("选择邮箱服务商", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = colors.ink)
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    presets.forEach { preset ->
                        val selected = preset.id == provider
                        Box(
                            modifier = Modifier
                                .clip(PaShapeTokens.pill)
                                .background(if (selected) colors.accent else colors.surface)
                                .border(1.dp, if (selected) colors.accent else colors.controlBorder, PaShapeTokens.pill)
                                .clickable(enabled = busyAction.isEmpty()) { applyPreset(preset.id) }
                                .padding(horizontal = 12.dp, vertical = 7.dp),
                        ) {
                            Text(
                                text = preset.name,
                                style = MaterialTheme.typography.labelMedium,
                                color = if (selected) colors.onAccent else colors.ink,
                            )
                        }
                    }
                }
                activePreset?.authHint?.takeIf { it.isNotBlank() }?.let { hint ->
                    Text(text = hint, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                }

                PaTextField(
                    label = "邮箱别名",
                    value = label,
                    onValueChange = { label = it },
                    placeholder = "如：工作邮箱、个人 QQ",
                    enabled = busyAction.isEmpty(),
                )
                PaTextField(
                    label = "邮箱地址",
                    value = email,
                    onValueChange = { next ->
                        if (username.isBlank() || username == email) username = next
                        email = next
                    },
                    placeholder = "name@example.com",
                    enabled = busyAction.isEmpty(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
                )
                PaTextField(
                    label = "登录用户名",
                    value = username,
                    onValueChange = { username = it },
                    supportingText = "通常与邮箱地址一致",
                    enabled = busyAction.isEmpty(),
                )
                PaPasswordField(
                    label = "授权码 / 应用专用密码",
                    value = password,
                    onValueChange = { password = it },
                    placeholder = if (editingMailbox != null) "留空表示保持原授权码" else "请输入授权码或应用专用密码",
                    supportingText = if (editingMailbox != null) "已加密托管，填写新值将验证并覆盖。" else null,
                    enabled = busyAction.isEmpty(),
                )

                Text("IMAP 收件服务器", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = colors.ink)
                PaTextField(
                    label = "IMAP 主机",
                    value = imapHost,
                    onValueChange = { imapHost = it },
                    placeholder = "imap.example.com",
                    enabled = busyAction.isEmpty(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                    PaTextField(
                        label = "IMAP 端口",
                        value = imapPort,
                        onValueChange = { imapPort = it },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        enabled = busyAction.isEmpty(),
                        modifier = Modifier.weight(1f),
                    )
                    EncryptionSelector(
                        label = "IMAP 加密",
                        value = imapEncryption,
                        enabled = busyAction.isEmpty(),
                        onSelect = { imapEncryption = it },
                        modifier = Modifier.weight(1f),
                    )
                }

                Text("SMTP 发件服务器", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = colors.ink)
                PaTextField(
                    label = "SMTP 主机",
                    value = smtpHost,
                    onValueChange = { smtpHost = it },
                    placeholder = "smtp.example.com",
                    enabled = busyAction.isEmpty(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                    PaTextField(
                        label = "SMTP 端口",
                        value = smtpPort,
                        onValueChange = { smtpPort = it },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        enabled = busyAction.isEmpty(),
                        modifier = Modifier.weight(1f),
                    )
                    EncryptionSelector(
                        label = "SMTP 加密",
                        value = smtpEncryption,
                        enabled = busyAction.isEmpty(),
                        onSelect = { smtpEncryption = it },
                        modifier = Modifier.weight(1f),
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("设为默认邮箱", style = MaterialTheme.typography.bodyMedium, color = colors.ink)
                        Text("对话未指定具体邮箱时自动使用", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                    }
                    Switch(
                        checked = isDefault,
                        onCheckedChange = { isDefault = it },
                        enabled = busyAction.isEmpty(),
                        colors = SwitchDefaults.colors(checkedTrackColor = colors.accent),
                    )
                }

                verifyResult?.let { res ->
                    PaBanner(
                        text = "IMAP: ${if (res.imapOk) "正常" else "失败"} · SMTP: ${if (res.smtpOk) "正常" else "失败"}" +
                            (res.errorMessage?.let { "（$it）" } ?: ""),
                        tone = if (res.ok) BannerTone.Notice else BannerTone.Error,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    PaSecondaryButton(
                        text = if (busyAction == "testing") "测试中…" else "测试连接",
                        enabled = busyAction.isEmpty() && formValid,
                        modifier = Modifier.weight(1f),
                        onClick = {
                            scope.launch {
                                busyAction = "testing"
                                error = null
                                notice = null
                                verifyResult = null
                                val currentEdit = editingMailbox
                                if (currentEdit != null && password.isBlank()) {
                                    mailboxRepository.testSavedMailbox(currentEdit.id)
                                        .onSuccess { res ->
                                            verifyResult = res.verify
                                            if (res.verify?.ok == true) notice = "IMAP 与 SMTP 验证通过。"
                                            else error = res.verify?.errorMessage ?: "连接测试失败"
                                        }
                                        .onFailure { err -> error = err.message ?: "连接测试失败" }
                                } else {
                                    mailboxRepository.testMailboxDraft(
                                        TestMailboxDraftRequest(
                                            label = label.trim().ifBlank { email.trim() },
                                            email = email.trim(),
                                            provider = provider,
                                            imapHost = imapHost.trim(),
                                            imapPort = parsedImapPort ?: 993,
                                            imapEncryption = imapEncryption,
                                            smtpHost = smtpHost.trim(),
                                            smtpPort = parsedSmtpPort ?: 465,
                                            smtpEncryption = smtpEncryption,
                                            username = username.trim().ifBlank { email.trim() },
                                            password = password.trim(),
                                        ),
                                    ).onSuccess { res ->
                                        verifyResult = res
                                        if (res.ok) notice = "IMAP 与 SMTP 连通性验证通过，可以保存授权。"
                                        else error = res.errorMessage ?: "连接测试失败"
                                    }.onFailure { err ->
                                        error = err.message ?: "连接测试失败"
                                    }
                                }
                                busyAction = ""
                            }
                        },
                    )
                    PaPrimaryButton(
                        text = if (editingMailbox != null) "保存修改" else "验证并保存",
                        loading = busyAction == "saving",
                        enabled = busyAction.isEmpty() && formValid,
                        modifier = Modifier.weight(1f),
                        onClick = {
                            scope.launch {
                                busyAction = "saving"
                                error = null
                                notice = null
                                val currentEdit = editingMailbox
                                val result = if (currentEdit == null) {
                                    mailboxRepository.createMailbox(
                                        CreateMailboxRequest(
                                            label = label.trim().ifBlank { email.trim() },
                                            email = email.trim(),
                                            provider = provider,
                                            imapHost = imapHost.trim(),
                                            imapPort = parsedImapPort ?: 993,
                                            imapEncryption = imapEncryption,
                                            smtpHost = smtpHost.trim(),
                                            smtpPort = parsedSmtpPort ?: 465,
                                            smtpEncryption = smtpEncryption,
                                            username = username.trim().ifBlank { email.trim() },
                                            password = password.trim(),
                                            isDefault = isDefault,
                                        ),
                                    )
                                } else {
                                    mailboxRepository.updateMailbox(
                                        currentEdit.id,
                                        UpdateMailboxRequest(
                                            revision = currentEdit.revision,
                                            label = label.trim().ifBlank { email.trim() },
                                            email = email.trim(),
                                            provider = provider,
                                            imapHost = imapHost.trim(),
                                            imapPort = parsedImapPort ?: 993,
                                            imapEncryption = imapEncryption,
                                            smtpHost = smtpHost.trim(),
                                            smtpPort = parsedSmtpPort ?: 465,
                                            smtpEncryption = smtpEncryption,
                                            username = username.trim().ifBlank { email.trim() },
                                            password = password.trim().takeIf { it.isNotEmpty() },
                                            isDefault = isDefault,
                                        ),
                                    )
                                }
                                result.onSuccess {
                                    onToast(if (currentEdit == null) "邮箱已授权并添加" else "邮箱配置已更新")
                                    password = ""
                                    editingMode = false
                                    load()
                                }.onFailure { err ->
                                    error = err.message ?: "保存邮箱失败，请检查配置和授权码。"
                                }
                                busyAction = ""
                            }
                        },
                    )
                }
            }
        }
    }

    deleteCandidate?.let { candidate ->
        PaConfirmDialog(
            title = "移除授权邮箱",
            message = "确认移除「${candidate.label}（${candidate.email}）」？该邮箱下尚未确认的邮件草稿卡片将失效。",
            confirmLabel = "确认移除",
            danger = true,
            busy = busyAction == "delete:${candidate.id}",
            onConfirm = {
                scope.launch {
                    busyAction = "delete:${candidate.id}"
                    error = null
                    mailboxRepository.deleteMailbox(candidate.id)
                        .onSuccess {
                            deleteCandidate = null
                            onToast("已移除邮箱「${candidate.label}」")
                            load()
                        }
                        .onFailure { err ->
                            error = err.message ?: "移除邮箱失败"
                            deleteCandidate = null
                        }
                    busyAction = ""
                }
            },
            onDismiss = { deleteCandidate = null },
        )
    }
}

@Composable
private fun MailboxStatusChip(
    text: String,
    toneSuccess: Boolean = false,
    toneDanger: Boolean = false,
) {
    val colors = PaTheme.colors
    val bg = when {
        toneDanger -> colors.dangerSurface
        toneSuccess -> colors.successSurface
        else -> colors.rail
    }
    val fg = when {
        toneDanger -> colors.danger
        toneSuccess -> colors.success
        else -> colors.secondary
    }
    Box(
        modifier = Modifier
            .clip(PaShapeTokens.pill)
            .background(bg)
            .border(1.dp, colors.divider, PaShapeTokens.pill)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(text = text, style = MaterialTheme.typography.labelSmall, color = fg)
    }
}

@Composable
private fun EncryptionSelector(
    label: String,
    value: String,
    enabled: Boolean,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(text = label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, color = colors.ink)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PaShapeTokens.control)
                .background(colors.rail)
                .border(1.dp, colors.controlBorder, PaShapeTokens.control)
                .padding(3.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            listOf("tls" to "TLS", "starttls" to "STARTTLS").forEach { (id, title) ->
                val active = value == id
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .clip(PaShapeTokens.control)
                        .background(if (active) colors.surface else colors.rail)
                        .clickable(enabled = enabled) { onSelect(id) }
                        .padding(vertical = 10.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (active) colors.ink else colors.secondary,
                    )
                }
            }
        }
    }
}
