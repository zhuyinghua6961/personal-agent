package com.personalagent.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.automirrored.outlined.HelpOutline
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
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.Clarification
import com.personalagent.core.model.ClarificationAnswer
import com.personalagent.core.model.ClarificationQuestion
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ClarificationBarAndSheet(
    turnId: String,
    clarification: Clarification,
    autoOpen: Boolean,
    available: Boolean,
    typingInChat: Boolean,
    onEnterChatReply: () -> Unit,
    onExitChatReply: () -> Unit,
    onSubmitAnswers: suspend (List<ClarificationAnswer>) -> String?,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    var sheetOpen by remember(turnId) { mutableStateOf(false) }
    var autoOpenedOnce by remember(turnId) { mutableStateOf(false) }

    LaunchedEffect(turnId, autoOpen, available, clarification.deferred) {
        if (autoOpen && available && clarification.deferred != true && !autoOpenedOnce) {
            autoOpenedOnce = true
            sheetOpen = true
        }
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.controlBorder, PaShapeTokens.panel)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = Icons.AutoMirrored.Outlined.HelpOutline,
            contentDescription = null,
            tint = colors.ink,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = when {
                typingInChat -> "输入框将回复这组澄清"
                clarification.deferred == true -> "可以稍后补充所需信息"
                else -> "请补充 ${clarification.questions.size} 项信息"
            },
            style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.Medium,
            color = colors.ink,
            modifier = Modifier.weight(1f),
        )
        if (typingInChat) {
            Text(
                text = "退出补答",
                style = MaterialTheme.typography.labelMedium,
                color = colors.secondary,
                modifier = Modifier
                    .clip(PaShapeTokens.xs)
                    .clickable(onClick = onExitChatReply)
                    .padding(horizontal = 6.dp, vertical = 4.dp),
            )
        }
        Box(
            modifier = Modifier
                .clip(PaShapeTokens.control)
                .background(colors.accent)
                .clickable {
                    autoOpenedOnce = true
                    sheetOpen = true
                }
                .padding(horizontal = 10.dp, vertical = 5.dp),
        ) {
            Text(
                text = if (clarification.deferred == true) "继续补充" else "查看问题",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.onAccent,
            )
        }
    }

    if (sheetOpen) {
        ClarificationModalSheet(
            turnId = turnId,
            clarification = clarification,
            available = available,
            onEnterChatReply = {
                sheetOpen = false
                onEnterChatReply()
            },
            onSubmitAnswers = { answers ->
                val error = onSubmitAnswers(answers)
                if (error == null) {
                    sheetOpen = false
                }
                error
            },
            onDismiss = { sheetOpen = false },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ClarificationModalSheet(
    turnId: String,
    clarification: Clarification,
    available: Boolean,
    onEnterChatReply: () -> Unit,
    onSubmitAnswers: suspend (List<ClarificationAnswer>) -> String?,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val drafts = remember(turnId) { mutableStateMapOf<String, ClarificationAnswer>() }
    var saving by remember(turnId) { mutableStateOf(false) }
    var error by remember(turnId) { mutableStateOf<String?>(null) }

    val preparedAnswers = clarification.questions.mapNotNull { q ->
        val draft = drafts[q.id] ?: return@mapNotNull null
        val trimmedText = draft.text?.trim().takeIf { !it.isNullOrEmpty() }
        if (!draft.optionId.isNullOrBlank() || draft.skipped == true || trimmedText != null) {
            draft.copy(text = trimmedText)
        } else {
            null
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!saving) onDismiss() },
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
                Text(
                    text = "补充信息",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                IconButton(onClick = { if (!saving) onDismiss() }, enabled = !saving) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                clarification.questions.forEach { question ->
                    ClarificationQuestionCard(
                        question = question,
                        draft = drafts[question.id],
                        enabled = !saving,
                        onUpdate = { next ->
                            drafts[question.id] = next
                            error = null
                        },
                    )
                }
            }

            error?.let {
                PaBanner(text = it, tone = BannerTone.Error)
            }

            HorizontalDivider(color = colors.divider)

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PaSecondaryButton(
                    text = "在聊天中回答",
                    onClick = onEnterChatReply,
                    enabled = !saving,
                    modifier = Modifier.weight(1f),
                )
                PaPrimaryButton(
                    text = if (saving) "正在提交…" else "提交回答",
                    onClick = {
                        if (!available || saving || preparedAnswers.isEmpty()) return@PaPrimaryButton
                        scope.launch {
                            saving = true
                            error = null
                            val failure = onSubmitAnswers(preparedAnswers)
                            if (failure != null) error = failure
                            saving = false
                        }
                    },
                    enabled = available && preparedAnswers.isNotEmpty(),
                    loading = saving,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun ClarificationQuestionCard(
    question: ClarificationQuestion,
    draft: ClarificationAnswer?,
    enabled: Boolean,
    onUpdate: (ClarificationAnswer) -> Unit,
) {
    val colors = PaTheme.colors
    val skipped = draft?.skipped == true

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = question.prompt,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.SemiBold,
            color = colors.ink,
        )

        val options = question.options.orEmpty()
        if (options.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                options.forEach { option ->
                    val selected = !skipped && draft?.optionId == option.id
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.control)
                            .clickable(enabled = enabled) {
                                onUpdate(
                                    ClarificationAnswer(
                                        questionId = question.id,
                                        optionId = option.id,
                                        text = draft?.text,
                                        skipped = false,
                                    ),
                                )
                            }
                            .padding(vertical = 4.dp, horizontal = 4.dp),
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        RadioButton(
                            selected = selected,
                            onClick = null,
                            enabled = enabled,
                            colors = RadioButtonDefaults.colors(
                                selectedColor = colors.ink,
                                unselectedColor = colors.secondary,
                            ),
                            modifier = Modifier.size(20.dp),
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = option.label,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.ink,
                                )
                                if (option.id == question.recommended) {
                                    Box(
                                        modifier = Modifier
                                            .clip(PaShapeTokens.pill)
                                            .background(colors.accentSoft)
                                            .padding(horizontal = 6.dp, vertical = 1.dp),
                                    ) {
                                        Text(
                                            text = "推荐",
                                            style = MaterialTheme.typography.labelMedium,
                                            fontWeight = FontWeight.SemiBold,
                                            color = colors.ink,
                                        )
                                    }
                                }
                            }
                            if (option.id == question.recommended && !question.recommendationReason.isNullOrBlank()) {
                                Text(
                                    text = question.recommendationReason!!,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.secondary,
                                )
                            }
                        }
                    }
                }
                if (!skipped && !draft?.optionId.isNullOrBlank()) {
                    Text(
                        text = "清除选择",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.secondary,
                        modifier = Modifier
                            .clickable(enabled = enabled) {
                                onUpdate(
                                    ClarificationAnswer(
                                        questionId = question.id,
                                        optionId = null,
                                        text = draft?.text,
                                        skipped = false,
                                    ),
                                )
                            }
                            .padding(vertical = 2.dp),
                    )
                }
            }
        }

        PaTextField(
            label = if (options.isNotEmpty()) "补充说明或直接填写答案" else "填写答案",
            value = if (skipped) "" else draft?.text.orEmpty(),
            onValueChange = { next ->
                if (next.length <= 600) {
                    onUpdate(
                        ClarificationAnswer(
                            questionId = question.id,
                            optionId = draft?.optionId,
                            text = next,
                            skipped = false,
                        ),
                    )
                }
            },
            enabled = enabled,
            singleLine = false,
        )

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = if (skipped) "已跳过 · 撤销" else "跳过此题",
                style = MaterialTheme.typography.labelMedium,
                color = colors.secondary,
                modifier = Modifier
                    .clickable(enabled = enabled) {
                        onUpdate(
                            ClarificationAnswer(
                                questionId = question.id,
                                optionId = null,
                                text = null,
                                skipped = !skipped,
                            ),
                        )
                    }
                    .padding(vertical = 2.dp),
            )
        }
        if (question.required && skipped) {
            Text(
                text = "跳过后，依赖这项信息的步骤需要等你补充。",
                style = MaterialTheme.typography.bodySmall,
                color = colors.warning,
            )
        }
    }
}
