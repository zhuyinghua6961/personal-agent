package com.personalagent.feature.chat

import androidx.compose.foundation.Canvas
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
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
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.ContextBudget
import com.personalagent.core.model.Message
import com.personalagent.core.model.estimateDraftTokens
import java.text.NumberFormat
import java.util.Locale

private val zhNumberFormat: NumberFormat
    get() = NumberFormat.getIntegerInstance(Locale.CHINA)

private val zhPercentFormat: NumberFormat
    get() = NumberFormat.getPercentInstance(Locale.CHINA).apply {
        maximumFractionDigits = 2
    }

fun formatQuantity(value: Int): String = zhNumberFormat.format(value)

fun formatCacheUsageLabel(budget: ContextBudget): String {
    val hit = budget.cacheHitTokens ?: return "未知"
    val input = budget.inputTokensActual
    val suffix = if (input != null && input > 0) {
        "（${zhPercentFormat.format(hit.toDouble() / input.toDouble())}）"
    } else {
        ""
    }
    return "${formatQuantity(hit)} Token$suffix"
}

data class ContextUsageSummary(
    val window: Int?,
    val reserve: Int?,
    val limit: Int?,
    val tokenizer: String?,
    val snapshot: ContextBudget?,
    val submitted: ContextBudget?,
    val inputActual: Int?,
    val outputActual: Int?,
    val usedTotal: Int?,
    val isEstimatedDisplay: Boolean,
    val fraction: Float?,
    val draftInput: Int?,
    val hasPriorInput: Boolean,
)

fun computeContextUsage(
    model: ChatModel?,
    messages: List<Message>,
    prompt: String,
): ContextUsageSummary {
    fun matchSnapshot(message: Message?): ContextBudget? {
        if (message == null || message.role != "assistant" || message.modelId != model?.id) return null
        return message.contextBudget?.takeIf {
            it.contextWindow == model?.contextWindow &&
                it.outputReserve == model?.outputReserve &&
                it.tokenizer == model?.tokenizer
        }
    }

    val latest = messages.lastOrNull()?.takeIf { it.role == "assistant" }
    val inFlight = latest != null && (latest.status == "queued" || latest.status == "generating")
    val latestSnapshot = matchSnapshot(latest)
    var fallbackMessage: Message? = null
    var fallbackSnapshot: ContextBudget? = null
    if (latestSnapshot == null || (inFlight && latestSnapshot.inputTokensActual == null)) {
        for (index in messages.lastIndex downTo 0) {
            val candidateMsg = messages[index]
            if (candidateMsg === latest) continue
            val candidateSnap = matchSnapshot(candidateMsg)
            if (candidateSnap != null && (candidateSnap.submitted == true || candidateSnap.inputTokensActual != null)) {
                fallbackMessage = candidateMsg
                fallbackSnapshot = candidateSnap
                break
            }
        }
    }
    val snapshot = latestSnapshot ?: fallbackSnapshot
    val reference = if (latestSnapshot != null) latest else (fallbackMessage ?: latest)
    val window = model?.contextWindow
    val reserve = model?.outputReserve
    val limit = if (window != null && reserve != null) window - reserve else null
    val tokenizer = model?.tokenizer
    val trimmed = prompt.trim()
    val estimate = if (trimmed.isNotEmpty() && limit != null && !tokenizer.isNullOrBlank()) {
        estimateDraftTokens(trimmed, tokenizer) + 4
    } else {
        null
    }
    val priorInput = snapshot?.inputTokensEstimate
    val responseTokens = if (estimate != null && reference?.status == "completed" && reference.content.isNotEmpty()) {
        estimateDraftTokens(reference.content, tokenizer) + 4
    } else {
        0
    }
    val draftInput = when {
        estimate == null -> null
        priorInput == null -> estimate
        else -> priorInput + responseTokens + estimate
    }
    val submitted = snapshot?.takeIf { it.submitted == true }
    val inputActual = submitted?.inputTokensActual
    val outputActual = submitted?.outputTokensActual
    val actualUsed = if (inputActual != null && outputActual != null) inputActual + outputActual else null
    val fallbackSubmitted = fallbackSnapshot?.takeIf { it.submitted == true }
    val fbInput = fallbackSubmitted?.inputTokensActual
    val fbOutput = fallbackSubmitted?.outputTokensActual
    val fallbackActual = if (fbInput != null && fbOutput != null) {
        fbInput + fbOutput
    } else {
        null
    }
    val generatingEstimate = if (inFlight && actualUsed == null) {
        submitted?.inputTokensEstimate ?: fallbackActual ?: fallbackSubmitted?.inputTokensEstimate
    } else {
        null
    }
    val usedTotal = actualUsed ?: generatingEstimate
    val isEstimatedDisplay = actualUsed == null && generatingEstimate != null
    val fraction = if (usedTotal != null && window != null && window > 0) {
        (usedTotal.toFloat() / window.toFloat()).coerceIn(0f, 1f)
    } else {
        null
    }
    return ContextUsageSummary(
        window = window,
        reserve = reserve,
        limit = limit,
        tokenizer = tokenizer,
        snapshot = snapshot,
        submitted = submitted,
        inputActual = inputActual,
        outputActual = outputActual,
        usedTotal = usedTotal,
        isEstimatedDisplay = isEstimatedDisplay,
        fraction = fraction,
        draftInput = draftInput,
        hasPriorInput = priorInput != null,
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ContextUsageRingButton(
    model: ChatModel?,
    messages: List<Message>,
    prompt: String,
    hasAttachments: Boolean,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    var showSheet by remember { mutableStateOf(false) }
    val usage = remember(model, messages, prompt) { computeContextUsage(model, messages, prompt) }
    val ringProgressColor = when {
        (usage.fraction ?: 0f) >= 0.85f -> colors.danger
        (usage.fraction ?: 0f) >= 0.65f -> colors.warning
        else -> colors.ink
    }

    Box(
        modifier = modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(colors.rail)
            .border(1.dp, colors.divider, CircleShape)
            .clickable { showSheet = true }
            .semantics { contentDescription = "上下文用量" },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(modifier = Modifier.size(16.dp)) {
            val strokePx = 2.dp.toPx()
            drawArc(
                color = colors.controlBorder,
                startAngle = 0f,
                sweepAngle = 360f,
                useCenter = false,
                style = Stroke(width = strokePx),
            )
            val fraction = usage.fraction
            if (fraction != null && fraction > 0f) {
                drawArc(
                    color = ringProgressColor,
                    startAngle = -90f,
                    sweepAngle = 360f * fraction.coerceIn(0.02f, 1f),
                    useCenter = false,
                    style = Stroke(width = strokePx, cap = StrokeCap.Round),
                )
            }
        }
    }

    if (showSheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { showSheet = false },
            sheetState = sheetState,
            containerColor = colors.surface,
            contentColor = colors.ink,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 20.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "上下文窗口",
                        style = MaterialTheme.typography.titleMedium,
                        color = colors.ink,
                    )
                    Text(
                        text = usage.fraction?.let {
                            val prefix = if (usage.isEstimatedDisplay) "生成中 · 约 " else "已用 "
                            "$prefix${zhPercentFormat.format(it.toDouble())}"
                        } ?: "暂无实际用量",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.secondary,
                    )
                }

                Text(
                    text = when {
                        usage.window == null -> "所选模型未提供窗口容量。"
                        usage.usedTotal == null -> "窗口容量 ${formatQuantity(usage.window)} tokens"
                        usage.isEstimatedDisplay -> "约 ${formatQuantity(usage.usedTotal)} / ${formatQuantity(usage.window)} tokens"
                        else -> "${formatQuantity(usage.usedTotal)} / ${formatQuantity(usage.window)} tokens"
                    },
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontWeight = FontWeight.SemiBold,
                        fontFeatureSettings = "tnum",
                    ),
                    color = colors.ink,
                )

                HorizontalDivider(color = colors.divider)

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    usage.inputActual?.let { MetricRow("实际输入", formatQuantity(it)) }
                    if (usage.inputActual == null && usage.submitted != null) {
                        MetricRow("已提交输入（估算）", formatQuantity(usage.submitted.inputTokensEstimate))
                    }
                    usage.outputActual?.let { MetricRow("实际输出", formatQuantity(it)) }
                    usage.reserve?.let { MetricRow("预留输出", formatQuantity(it)) }
                    usage.limit?.let { MetricRow("有效输入上限", formatQuantity(it)) }
                    usage.draftInput?.let {
                        MetricRow(
                            label = if (usage.hasPriorInput) "预计输入（含草稿）" else "草稿文本（估算）",
                            value = formatQuantity(it),
                        )
                    }
                    usage.submitted?.let { MetricRow("缓存命中", formatCacheUsageLabel(it)) }
                }

                val snap = usage.snapshot
                if (snap != null && (snap.historyTokens != null || snap.attachmentTokens != null ||
                        snap.webTokens != null || snap.compressionBeforeTokens != null)
                ) {
                    HorizontalDivider(color = colors.divider)
                    Text(
                        text = "最近一轮输入明细（估算）",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.secondary,
                    )
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        snap.historyTokens?.let { MetricRow("对话历史", formatQuantity(it)) }
                        snap.attachmentTokens?.let { MetricRow("附件", formatQuantity(it)) }
                        snap.webTokens?.let { MetricRow("网页资料", formatQuantity(it)) }
                        snap.compressionBeforeTokens?.let {
                            MetricRow("压缩前后", "${formatQuantity(it)} → ${formatQuantity(snap.inputTokensEstimate)}")
                        }
                    }
                }

                if (hasAttachments) {
                    Text(
                        text = "新附件的用量将在读取后计入。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
                if (usage.tokenizer == "utf8" && (usage.draftInput != null || usage.snapshot != null)) {
                    Text(
                        text = "输入估算按字节计算。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }

                Spacer(modifier = Modifier.height(12.dp))
            }
        }
    }
}

@Composable
private fun MetricRow(label: String, value: String) {
    val colors = PaTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = colors.secondary,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodyMedium.copy(
                fontWeight = FontWeight.Medium,
                fontFeatureSettings = "tnum",
            ),
            color = colors.ink,
        )
    }
}
