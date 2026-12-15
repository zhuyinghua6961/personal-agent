package com.personalagent.feature.composer

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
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
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.SmartToy
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.Skill
import com.personalagent.core.model.readSkillCommand
import java.util.Locale

private enum class SkillPopupMode { NONE, SLASH, MANUAL }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ComposerBar(
    prompt: String,
    onPromptChange: (String) -> Unit,
    models: List<ChatModel>,
    selectedModelId: String,
    currentModel: ChatModel?,
    thinkingMode: String,
    thinkingEffort: String,
    skills: List<Skill>,
    draftAttachments: List<DraftAttachmentItem>,
    speechState: SpeechUiState,
    sending: Boolean,
    canSend: Boolean,
    stopping: Boolean,
    replyingToClarification: Boolean,
    onSelectModel: (String) -> Unit,
    onSelectThinkingMode: (String) -> Unit,
    onSelectThinkingEffort: (String) -> Unit,
    onRefreshModels: () -> Unit,
    onSend: () -> Unit,
    onStop: (() -> Unit)?,
    onPickFiles: () -> Unit,
    onPickPhotos: () -> Unit,
    onRetryAttachment: (String) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onStartVoice: () -> Unit,
    onFinishVoice: () -> Unit,
    onCancelVoice: () -> Unit,
    onDismissVoiceStatus: () -> Unit,
    contextUsageButton: @Composable () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    var addMenuExpanded by remember { mutableStateOf(false) }
    var skillPopupMode by remember { mutableStateOf(SkillPopupMode.NONE) }
    var skillSearchQuery by remember { mutableStateOf("") }
    var showModelSheet by remember { mutableStateOf(false) }

    val activeCommand = remember(prompt, skills) { readSkillCommand(prompt, skills) }
    val activeSkill = activeCommand?.skill
    val effectiveMode = resolveThinkingMode(currentModel, thinkingMode)
    val availableEfforts = resolveAvailableEfforts(currentModel, effectiveMode)
    val effectiveEffort = resolveThinkingEffort(currentModel, effectiveMode, thinkingEffort)
    val filteredSkills = remember(skills, skillSearchQuery) { filterSkills(skills, skillSearchQuery) }
    val voiceBusy = speechState.phase != SpeechPhase.IDLE
    val canAddMoreFiles = draftAttachments.size < MAX_DRAFT_ATTACHMENTS

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        AnimatedVisibility(
            visible = skillPopupMode != SkillPopupMode.NONE && !sending,
            enter = fadeIn(),
            exit = fadeOut(),
        ) {
            SkillPickerCard(
                showSearch = skillPopupMode == SkillPopupMode.MANUAL,
                query = skillSearchQuery,
                onQueryChange = { skillSearchQuery = it },
                matches = filteredSkills,
                onSelect = { skill ->
                    onPromptChange(applySkillSelection(prompt, skill, skills))
                    skillPopupMode = SkillPopupMode.NONE
                    skillSearchQuery = ""
                },
                onClose = {
                    skillPopupMode = SkillPopupMode.NONE
                    skillSearchQuery = ""
                },
            )
        }

        Surface(
            shape = PaShapeTokens.composer,
            color = colors.surface,
            shadowElevation = if (colors.isDark) 0.dp else 2.dp,
            modifier = Modifier
                .fillMaxWidth()
                .border(1.dp, colors.controlBorder, PaShapeTokens.composer),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 14.dp, end = 10.dp, top = 12.dp, bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (draftAttachments.isNotEmpty()) {
                    DraftAttachmentStrip(
                        items = draftAttachments,
                        disabled = sending,
                        onRetry = onRetryAttachment,
                        onRemove = onRemoveAttachment,
                    )
                }

                if (activeSkill != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier
                                .clip(PaShapeTokens.pill)
                                .background(colors.accentSoft)
                                .padding(horizontal = 8.dp, vertical = 3.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.AutoAwesome,
                                contentDescription = null,
                                tint = colors.ink,
                                modifier = Modifier.size(13.dp),
                            )
                            Text(
                                text = activeSkill.name,
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.ink,
                            )
                        }
                        Text(
                            text = activeSkill.inputHint.ifBlank { activeSkill.description },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.secondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Icon(
                            imageVector = Icons.Outlined.Close,
                            contentDescription = "移除技能 ${activeSkill.name}",
                            tint = colors.secondary,
                            modifier = Modifier
                                .size(16.dp)
                                .clip(CircleShape)
                                .clickable(enabled = !sending) {
                                    onPromptChange(activeCommand.request)
                                },
                        )
                    }
                }

                if (voiceBusy || !speechState.statusMessage.isNullOrBlank()) {
                    VoiceStatusStrip(
                        speechState = speechState,
                        onFinish = onFinishVoice,
                        onCancel = onCancelVoice,
                        onDismiss = onDismissVoiceStatus,
                    )
                }

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 38.dp, max = 140.dp)
                        .padding(end = 4.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    if (prompt.isEmpty()) {
                        Text(
                            text = if (replyingToClarification) {
                                "直接输入补充回答…"
                            } else {
                                "向 Personal Agent 提问，输入 / 调用技能…"
                            },
                            style = MaterialTheme.typography.bodyLarge,
                            color = colors.secondary,
                        )
                    }
                    BasicTextField(
                        value = prompt,
                        onValueChange = { next ->
                            onPromptChange(next)
                            val (shouldOpen, query) = shouldOpenSlashSkillPicker(next, skills)
                            if (shouldOpen) {
                                skillPopupMode = SkillPopupMode.SLASH
                                skillSearchQuery = query
                            } else if (skillPopupMode == SkillPopupMode.SLASH) {
                                skillPopupMode = SkillPopupMode.NONE
                                skillSearchQuery = ""
                            }
                        },
                        enabled = !sending,
                        maxLines = 6,
                        textStyle = MaterialTheme.typography.bodyLarge.copy(color = colors.ink),
                        cursorBrush = SolidColor(colors.ink),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Box {
                            Box(
                                modifier = Modifier
                                    .size(34.dp)
                                    .clip(CircleShape)
                                    .background(colors.rail)
                                    .border(1.dp, colors.divider, CircleShape)
                                    .clickable(enabled = !sending) { addMenuExpanded = true },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = Icons.Outlined.Add,
                                    contentDescription = "添加内容",
                                    tint = colors.ink,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                            DropdownMenu(
                                expanded = addMenuExpanded,
                                onDismissRequest = { addMenuExpanded = false },
                                containerColor = colors.surface,
                            ) {
                                DropdownMenuItem(
                                    text = { Text("添加文件", color = colors.ink) },
                                    enabled = canAddMoreFiles,
                                    leadingIcon = {
                                        Icon(
                                            imageVector = Icons.Outlined.AttachFile,
                                            contentDescription = null,
                                            tint = colors.secondary,
                                            modifier = Modifier.size(17.dp),
                                        )
                                    },
                                    onClick = {
                                        addMenuExpanded = false
                                        onPickFiles()
                                    },
                                )
                                DropdownMenuItem(
                                    text = { Text("从相册选择图片", color = colors.ink) },
                                    enabled = canAddMoreFiles,
                                    leadingIcon = {
                                        Icon(
                                            imageVector = Icons.Outlined.Image,
                                            contentDescription = null,
                                            tint = colors.secondary,
                                            modifier = Modifier.size(17.dp),
                                        )
                                    },
                                    onClick = {
                                        addMenuExpanded = false
                                        onPickPhotos()
                                    },
                                )
                                DropdownMenuItem(
                                    text = { Text("添加技能", color = colors.ink) },
                                    leadingIcon = {
                                        Icon(
                                            imageVector = Icons.Outlined.AutoAwesome,
                                            contentDescription = null,
                                            tint = colors.secondary,
                                            modifier = Modifier.size(17.dp),
                                        )
                                    },
                                    onClick = {
                                        addMenuExpanded = false
                                        skillSearchQuery = ""
                                        skillPopupMode = SkillPopupMode.MANUAL
                                    },
                                )
                            }
                        }

                        val thinkingSuffix = buildString {
                            if (effectiveMode != "default") {
                                append(" · 思考")
                                append(thinkingModeLabel(effectiveMode))
                            } else if (effectiveEffort.isNotEmpty()) {
                                append(" · ")
                                append(effectiveEffort)
                            }
                        }
                        Row(
                            modifier = Modifier
                                .clip(PaShapeTokens.pill)
                                .background(colors.rail)
                                .border(1.dp, colors.divider, PaShapeTokens.pill)
                                .clickable(enabled = !sending) { showModelSheet = true }
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.SmartToy,
                                contentDescription = null,
                                tint = colors.secondary,
                                modifier = Modifier.size(14.dp),
                            )
                            Text(
                                text = (currentModel?.name ?: selectedModelId.ifBlank { "暂无可用模型" }) + thinkingSuffix,
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            Icon(
                                imageVector = Icons.Outlined.KeyboardArrowDown,
                                contentDescription = "选择模型和思考设置",
                                tint = colors.secondary,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        contextUsageButton()

                        if (!voiceBusy) {
                            Box(
                                modifier = Modifier
                                    .size(34.dp)
                                    .clip(CircleShape)
                                    .background(colors.rail)
                                    .border(1.dp, colors.divider, CircleShape)
                                    .clickable(enabled = !sending, onClick = onStartVoice)
                                    .semantics { contentDescription = "语音输入" },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = Icons.Outlined.Mic,
                                    contentDescription = null,
                                    tint = if (sending) colors.secondary.copy(alpha = 0.4f) else colors.ink,
                                    modifier = Modifier.size(17.dp),
                                )
                            }
                        }

                        if (onStop != null) {
                            Box(
                                modifier = Modifier
                                    .size(36.dp)
                                    .clip(CircleShape)
                                    .background(colors.accent)
                                    .clickable(enabled = !stopping, onClick = onStop)
                                    .semantics { contentDescription = "停止生成" },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (stopping) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(15.dp),
                                        strokeWidth = 2.dp,
                                        color = colors.onAccent,
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.Filled.Stop,
                                        contentDescription = null,
                                        tint = colors.onAccent,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            }
                        } else {
                            val activeSend = canSend && !sending && !voiceBusy
                            Box(
                                modifier = Modifier
                                    .size(36.dp)
                                    .clip(CircleShape)
                                    .background(if (activeSend) colors.accent else colors.accent.copy(alpha = 0.25f))
                                    .clickable(enabled = activeSend, onClick = {
                                        skillPopupMode = SkillPopupMode.NONE
                                        onSend()
                                    })
                                    .semantics { contentDescription = "发送消息" },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (sending) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(15.dp),
                                        strokeWidth = 2.dp,
                                        color = colors.onAccent,
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.Outlined.ArrowUpward,
                                        contentDescription = null,
                                        tint = colors.onAccent,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (showModelSheet) {
        ModelThinkingSheet(
            models = models,
            selectedModelId = selectedModelId,
            currentModel = currentModel,
            effectiveMode = effectiveMode,
            availableEfforts = availableEfforts,
            effectiveEffort = effectiveEffort,
            onSelectModel = onSelectModel,
            onSelectThinkingMode = onSelectThinkingMode,
            onSelectThinkingEffort = onSelectThinkingEffort,
            onRefreshModels = onRefreshModels,
            onDismiss = { showModelSheet = false },
        )
    }
}

@Composable
private fun VoiceStatusStrip(
    speechState: SpeechUiState,
    onFinish: () -> Unit,
    onCancel: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val minutes = speechState.elapsedSeconds / 60
    val seconds = speechState.elapsedSeconds % 60
    val formattedTime = String.format(Locale.US, "%02d:%02d", minutes, seconds)

    val containerBg = if (speechState.isError) colors.dangerSurface else colors.rail
    val borderColor = if (speechState.isError) colors.danger.copy(alpha = 0.35f) else colors.divider

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(containerBg)
            .border(1.dp, borderColor, PaShapeTokens.panel)
            .padding(horizontal = 10.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        when (speechState.phase) {
            SpeechPhase.RECORDING -> {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(colors.danger),
                )
                Text(
                    text = "正在录音",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.ink,
                )
                Text(
                    text = formattedTime,
                    style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"),
                    color = colors.secondary,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .clip(PaShapeTokens.control)
                        .background(colors.accent)
                        .clickable(onClick = onFinish)
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                ) {
                    Text(
                        text = "结束",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.onAccent,
                    )
                }
                Text(
                    text = "取消",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.secondary,
                    modifier = Modifier
                        .clip(PaShapeTokens.xs)
                        .clickable(onClick = onCancel)
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                )
            }
            SpeechPhase.TRANSCRIBING -> {
                CircularProgressIndicator(
                    modifier = Modifier.size(13.dp),
                    strokeWidth = 1.8.dp,
                    color = colors.ink,
                )
                Text(
                    text = "正在转写…",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.ink,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = "取消",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.secondary,
                    modifier = Modifier
                        .clip(PaShapeTokens.xs)
                        .clickable(onClick = onCancel)
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                )
            }
            SpeechPhase.IDLE -> {
                Text(
                    text = speechState.statusMessage.orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (speechState.isError) colors.danger else colors.secondary,
                    modifier = Modifier.weight(1f),
                )
                Icon(
                    imageVector = Icons.Outlined.Close,
                    contentDescription = "关闭提示",
                    tint = colors.secondary,
                    modifier = Modifier
                        .size(15.dp)
                        .clip(CircleShape)
                        .clickable(onClick = onDismiss),
                )
            }
        }
    }
}

@Composable
private fun SkillPickerCard(
    showSearch: Boolean,
    query: String,
    onQueryChange: (String) -> Unit,
    matches: List<Skill>,
    onSelect: (Skill) -> Unit,
    onClose: () -> Unit,
) {
    val colors = PaTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.surface)
            .border(1.dp, colors.controlBorder, PaShapeTokens.panel)
            .padding(vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "可用技能",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.secondary,
            )
            Icon(
                imageVector = Icons.Outlined.Close,
                contentDescription = "关闭技能选择",
                tint = colors.secondary,
                modifier = Modifier
                    .size(16.dp)
                    .clip(CircleShape)
                    .clickable(onClick = onClose),
            )
        }

        if (showSearch) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp)
                    .clip(PaShapeTokens.control)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.control)
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Search,
                    contentDescription = null,
                    tint = colors.secondary,
                    modifier = Modifier.size(15.dp),
                )
                Box(modifier = Modifier.weight(1f)) {
                    if (query.isEmpty()) {
                        Text(
                            text = "搜索技能",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.secondary,
                        )
                    }
                    BasicTextField(
                        value = query,
                        onValueChange = onQueryChange,
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodySmall.copy(color = colors.ink),
                        cursorBrush = SolidColor(colors.ink),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }

        if (matches.isEmpty()) {
            Text(
                text = if (query.isNotBlank()) "没有匹配的技能" else "暂无可用技能，请到技能市场安装或启用。",
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            )
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 200.dp),
                contentPadding = PaddingValues(horizontal = 6.dp),
            ) {
                items(matches, key = { it.id }) { skill ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.control)
                            .clickable { onSelect(skill) }
                            .padding(horizontal = 8.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.AutoAwesome,
                            contentDescription = null,
                            tint = colors.ink,
                            modifier = Modifier
                                .padding(top = 2.dp)
                                .size(15.dp),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = skill.name,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Medium,
                                color = colors.ink,
                            )
                            if (skill.description.isNotBlank()) {
                                Text(
                                    text = skill.description,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.secondary,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ModelThinkingSheet(
    models: List<ChatModel>,
    selectedModelId: String,
    currentModel: ChatModel?,
    effectiveMode: String,
    availableEfforts: List<String>,
    effectiveEffort: String,
    onSelectModel: (String) -> Unit,
    onSelectThinkingMode: (String) -> Unit,
    onSelectThinkingEffort: (String) -> Unit,
    onRefreshModels: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "模型与思考设置",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                IconButton(onClick = onRefreshModels) {
                    Icon(
                        imageVector = Icons.Outlined.Refresh,
                        contentDescription = "刷新模型目录",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            if (selectedModelId.isNotBlank() && currentModel == null) {
                Text(
                    text = "$selectedModelId（已停用）",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.danger,
                )
            }

            if (models.isEmpty()) {
                Text(
                    text = "暂无可用模型，请点击右上角刷新重试。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.secondary,
                    modifier = Modifier.padding(vertical = 8.dp),
                )
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 320.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    items(models, key = { it.id }) { model ->
                        val selected = model.id == selectedModelId
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(PaShapeTokens.panel)
                                .background(if (selected) colors.accentSoft else colors.rail)
                                .border(
                                    width = 1.dp,
                                    color = if (selected) colors.controlBorderStrong else colors.divider,
                                    shape = PaShapeTokens.panel,
                                )
                                .clickable { onSelectModel(model.id) }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = model.name,
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = colors.ink,
                                    )
                                    Text(
                                        text = model.providerName,
                                        style = MaterialTheme.typography.labelMedium,
                                        color = colors.secondary,
                                    )
                                }
                                model.billingQuote?.let { quote ->
                                    Text(
                                        text = "${quote.currency} ${quote.input} 输入 / ${quote.output} 输出（每百万 token）",
                                        style = MaterialTheme.typography.bodySmall.copy(
                                            fontFeatureSettings = "tnum",
                                        ),
                                        color = colors.secondary,
                                    )
                                }
                            }
                            if (selected) {
                                Icon(
                                    imageVector = Icons.Outlined.Check,
                                    contentDescription = "已选中",
                                    tint = colors.ink,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                    }
                }
            }

            val thinkingModes = currentModel?.thinking?.modes.orEmpty()
            if (thinkingModes.isNotEmpty() || availableEfforts.isNotEmpty()) {
                HorizontalDivider(color = colors.divider)
            }

            if (thinkingModes.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = "本轮思考",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.secondary,
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val allModes = listOf("default") + thinkingModes
                        allModes.forEach { option ->
                            SelectableChip(
                                label = thinkingModeLabel(option),
                                selected = option == effectiveMode,
                                onClick = { onSelectThinkingMode(option) },
                            )
                        }
                    }
                }
            }

            if (availableEfforts.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = "推理强度",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.secondary,
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        SelectableChip(
                            label = "默认",
                            selected = effectiveEffort.isEmpty(),
                            onClick = { onSelectThinkingEffort("") },
                        )
                        availableEfforts.forEach { option ->
                            SelectableChip(
                                label = option,
                                selected = option == effectiveEffort,
                                onClick = { onSelectThinkingEffort(option) },
                            )
                        }
                    }
                }
            }

            Spacer(modifier = Modifier.height(10.dp))
        }
    }
}

@Composable
private fun SelectableChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Box(
        modifier = Modifier
            .clip(PaShapeTokens.pill)
            .background(if (selected) colors.accent else colors.rail)
            .border(
                width = 1.dp,
                color = if (selected) colors.accent else colors.controlBorder,
                shape = PaShapeTokens.pill,
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
    ) {
        Text(
            text = label,
            fontSize = 13.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) colors.onAccent else colors.ink,
        )
    }
}
