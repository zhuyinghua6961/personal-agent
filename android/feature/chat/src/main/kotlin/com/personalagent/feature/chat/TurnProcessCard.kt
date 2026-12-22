package com.personalagent.feature.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.FormatAlignLeft
import androidx.compose.material.icons.automirrored.outlined.MenuBook
import androidx.compose.material.icons.outlined.AccountTree
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.DocumentScanner
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.SmartToy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.Message
import com.personalagent.core.model.TurnStep
import com.personalagent.core.model.TurnStepAgent
import com.personalagent.core.model.WebSource
import com.personalagent.core.model.agentErrorMessage
import com.personalagent.core.model.agentStatusLabel
import com.personalagent.core.model.mcpErrorMessage
import com.personalagent.core.ui.MarkdownLinks
import kotlinx.coroutines.delay
import java.text.NumberFormat
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private data class StepPresentation(
    val defaultLabel: String,
    val activeLabel: String,
    val icon: ImageVector,
)

private fun stepPresentation(kind: String): StepPresentation = when (kind) {
    "retry" -> StepPresentation("重试", "正在重试…", Icons.Outlined.Schedule)
    "queue" -> StepPresentation("排队", "排队中…", Icons.Outlined.Schedule)
    "agent" -> StepPresentation("子 Agent", "子 Agent 执行中…", Icons.Outlined.SmartToy)
    "skill" -> StepPresentation("运行技能", "正在运行技能…", Icons.Outlined.AccountTree)
    "harness" -> StepPresentation("准备资料", "正在准备资料…", Icons.Outlined.AccountTree)
    "intent" -> StepPresentation("识别请求", "正在识别请求…", Icons.Outlined.AccountTree)
    "vision" -> StepPresentation("图片理解", "正在理解图片…", Icons.Outlined.DocumentScanner)
    "mcp_tool" -> StepPresentation("MCP 工具", "正在调用 MCP 工具…", Icons.Outlined.Cable)
    "mcp_confirmation" -> StepPresentation("MCP 调用确认", "等待确认…", Icons.Outlined.Cable)
    "tool" -> StepPresentation("运行工具", "正在运行工具…", Icons.Outlined.AccountTree)
    "ocr" -> StepPresentation("OCR", "正在识别图片或文档…", Icons.Outlined.DocumentScanner)
    "document" -> StepPresentation("读取附件", "正在读取附件…", Icons.Outlined.DocumentScanner)
    "web_search" -> StepPresentation("搜索网页", "正在搜索网页…", Icons.Outlined.Search)
    "web_fetch" -> StepPresentation("读取网页", "正在读取网页…", Icons.AutoMirrored.Outlined.MenuBook)
    "web_evidence" -> StepPresentation("采用网页资料", "正在整理网页资料…", Icons.AutoMirrored.Outlined.MenuBook)
    "compression" -> StepPresentation("压缩对话历史", "正在压缩对话历史…", Icons.AutoMirrored.Outlined.FormatAlignLeft)
    "reasoning" -> StepPresentation("思考", "思考中…", Icons.Outlined.Psychology)
    "model" -> StepPresentation("启动回答模型", "等待模型响应…", Icons.Outlined.Psychology)
    "answer" -> StepPresentation("撰写回答", "正在回答", Icons.AutoMirrored.Outlined.FormatAlignLeft)
    "fallback" -> StepPresentation("切换备用模型", "正在切换备用模型…", Icons.Outlined.AccountTree)
    else -> StepPresentation("处理请求", "正在处理…", Icons.Outlined.AccountTree)
}

private val TOOL_LABELS = mapOf(
    "calculator" to "计算器",
    "current_time" to "当前时间",
    "date_add" to "日期加减",
    "date_diff" to "日期差值",
    "timezone_convert" to "时区换算",
    "table_read" to "读取表格",
    "table_filter" to "筛选表格",
    "table_group" to "分组汇总",
    "table_reconcile" to "表格对账",
)

fun builtinFailureMessage(code: String): String = when (code) {
    "BUILTIN_KEY_REQUIRED" -> "平台尚未配置 DeepSeek API Key"
    "BUILTIN_CREDENTIAL_UNAVAILABLE" -> "暂时无法读取平台的 DeepSeek 密钥"
    "BUILTIN_AUTH_FAILED" -> "平台的 DeepSeek 密钥验证失败"
    "BUILTIN_INSUFFICIENT_BALANCE" -> "DeepSeek 账户余额不足"
    "BUILTIN_RATE_LIMITED" -> "DeepSeek 请求限流，请稍后重试"
    "BUILTIN_TIMEOUT" -> "DeepSeek 调用超时"
    "BUILTIN_URL_INVALID" -> "请输入公开可访问的 HTTP(S) 链接"
    "BUILTIN_FETCH_FAILED" -> "DeepSeek 无法读取该网页"
    "BUILTIN_EMPTY_PAGE" -> "网页仅返回标题，正文不可用"
    "BUILTIN_CONTEXT_LIMIT" -> "当前模型没有足够的上下文空间接收网页资料"
    "OCR_OUTPUT_TRUNCATED" -> "识别结果不完整，已保留可用文字"
    "CONTEXT_SUMMARY_FALLBACK" -> "压缩未完成，继续使用可用的摘要和近期轮次"
    "TABLE_VERIFY_FAILED" -> "表格数据核验或公式校验未通过，已阻断输出"
    "TABLE_WORKER_UNAVAILABLE" -> "表格转换沙箱服务暂时不可用"
    "TABLE_DRY_RUN_FAILED" -> "映射试算未通过预校验，请调整规则后重试"
    "TABLE_MAPPING_INVALID" -> "未能生成有效字段映射方案"
    else -> if (code.startsWith("BUILTIN_")) "DeepSeek 服务暂时不可用" else ""
}

private val MCP_SETTINGS_ERROR_CODES = setOf(
    "MCP_AUTH_FAILED",
    "MCP_PERMISSION_DENIED",
    "MCP_TOOL_CHANGED",
    "MCP_CONNECTION_REQUIRED",
)

fun stepFailureMessage(code: String?): String {
    if (code.isNullOrBlank()) return ""
    return if (code.startsWith("MCP_")) {
        mcpErrorMessage(code)
    } else {
        builtinFailureMessage(code)
    }
}

fun mcpStepStateLabel(step: TurnStep): String {
    return when (step.activity?.mcp?.confirmation) {
        "pending" -> "已发起"
        "allowed" -> "已允许"
        "skipped" -> "已跳过"
        else -> when {
            step.errorCode == "TURN_CANCELLED" -> "已取消"
            step.status == "running" -> "进行中"
            step.status == "completed" -> "已完成"
            else -> "失败"
        }
    }
}

internal fun hasPendingMcpRetryAt(steps: List<TurnStep>, nowMs: Long): Boolean =
    steps.any { step ->
        val retryAtMs = parseEpochMs(step.activity?.mcp?.retryAt)
        retryAtMs != null && retryAtMs > nowMs
    }

private fun formatDurationMs(ms: Long): String {
    val safe = ms.coerceAtLeast(0L)
    return if (safe < 1000L) {
        "${NumberFormat.getIntegerInstance(Locale.CHINA).format(safe)} 毫秒"
    } else {
        val nf = NumberFormat.getNumberInstance(Locale.CHINA).apply { maximumFractionDigits = 1 }
        "${nf.format(safe / 1000.0)} 秒"
    }
}

private fun parseEpochMs(iso: String?): Long? {
    if (iso.isNullOrBlank()) return null
    return runCatching { Instant.parse(iso).toEpochMilli() }
        .recoverCatching { OffsetDateTime.parse(iso).toInstant().toEpochMilli() }
        .getOrNull()
}

private val FETCHED_AT_FORMATTER: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm").withZone(ZoneId.systemDefault())

private val RETRY_AT_FORMATTER: DateTimeFormatter =
    DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault())

@Composable
fun TurnProcessCard(
    message: Message,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenMcpSettings: ((String?) -> Unit)? = null,
    onRetryMcp: (() -> Unit)? = null,
    onOpenAgentThread: ((String) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val steps = message.steps.orEmpty()
    val status = message.status
    val active = status == "queued" || status == "generating"

    var expanded by remember(message.id) { mutableStateOf(active) }
    var userToggled by remember(message.id) { mutableStateOf(false) }
    LaunchedEffect(active) {
        if (!userToggled) {
            expanded = active
        }
    }

    var nowMs by remember(message.id) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(active, steps, message.id) {
        if (!active && !hasPendingMcpRetryAt(steps, System.currentTimeMillis())) return@LaunchedEffect
        while (true) {
            val current = System.currentTimeMillis()
            nowMs = current
            if (!active && !hasPendingMcpRetryAt(steps, current)) break
            delay(1_000L)
        }
    }

    val runningStep = remember(steps) { steps.lastOrNull { it.status == "running" } }
    val runningAgentCount = remember(steps) { steps.count { it.kind == "agent" && it.status == "running" } }
    val completedState = when {
        message.clarification != null -> "待补充信息"
        message.skill?.status == "needs_input" -> "待补充资料"
        message.skill?.status == "partial" -> "部分完成"
        else -> "已完成"
    }
    val statusLabel = when {
        status == "queued" -> "排队中…"
        status == "completed" -> completedState
        message.error?.code == "TURN_CANCELLED" -> "已取消"
        status == "failed" -> "生成失败"
        message.content.isNotEmpty() -> "正在回答"
        runningAgentCount > 1 -> "$runningAgentCount 个子 Agent 执行中…"
        runningStep != null -> stepPresentation(runningStep.kind).activeLabel
        else -> "准备回答…"
    }

    val startMs = parseEpochMs(steps.firstOrNull()?.startedAt ?: message.queuedAt)
    val finishMs = if (active) {
        nowMs
    } else {
        steps.mapNotNull { parseEpochMs(it.finishedAt) }.maxOrNull()
    }
    val totalElapsedLabel = if (startMs != null && finishMs != null && finishMs >= startMs) {
        formatDurationMs(finishMs - startMs)
    } else {
        ""
    }
    val legacySources = if (steps.none { it.kind == "web_evidence" }) {
        message.web?.sources.orEmpty()
    } else {
        emptyList()
    }

    val statusColor = when {
        status == "failed" || message.error?.code == "TURN_CANCELLED" -> colors.danger
        status == "completed" -> colors.success
        else -> colors.secondary
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable {
                    userToggled = true
                    expanded = !expanded
                }
                .padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.Outlined.AccountTree,
                contentDescription = null,
                tint = colors.secondary,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = message.skill?.name?.takeIf { it.isNotBlank() } ?: "执行过程",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
            )
            Text(
                text = statusLabel,
                style = MaterialTheme.typography.labelMedium,
                color = statusColor,
                modifier = Modifier.weight(1f),
            )
            if (totalElapsedLabel.isNotEmpty()) {
                Text(
                    text = totalElapsedLabel,
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.secondary,
                )
            }
            Icon(
                imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                contentDescription = if (expanded) "收起执行过程" else "展开执行过程",
                tint = colors.secondary,
                modifier = Modifier.size(16.dp),
            )
        }

        AnimatedVisibility(visible = expanded) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                HorizontalDivider(color = colors.divider)

                if (message.skill?.status == "partial") {
                    Text(
                        text = "已完成可用资料的分析，部分范围待补充。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
                val segmentsPlanned = message.skill?.coverage?.segmentsPlanned
                if (segmentsPlanned != null && segmentsPlanned > 0) {
                    Text(
                        text = "已读取 ${message.skill?.coverage?.segmentsRead ?: 0} / $segmentsPlanned 个资料片段",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
                if (message.contextBudget?.submitted == true && !active) {
                    Text(
                        text = "本轮缓存命中 ${formatCacheUsageLabel(message.contextBudget!!)}",
                        style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                        color = colors.secondary,
                    )
                }

                if (steps.isEmpty()) {
                    Text(
                        text = if (active) "开始处理后将在这里显示步骤。" else "暂无执行记录",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        steps.forEach { step ->
                            TurnStepRow(
                                step = step,
                                nowMs = nowMs,
                                onOpenWebSnapshot = onOpenWebSnapshot,
                                onOpenExternalUrl = onOpenExternalUrl,
                                onOpenMcpSettings = onOpenMcpSettings,
                                onRetryMcp = onRetryMcp,
                                onOpenAgentThread = onOpenAgentThread,
                            )
                        }
                    }
                }

                message.web?.errorCode?.takeIf { it.isNotBlank() }?.let { code ->
                    val errText = builtinFailureMessage(code)
                    if (errText.isNotEmpty()) {
                        Text(
                            text = errText,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.danger,
                        )
                    }
                }

                if (legacySources.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        legacySources.forEach { src ->
                            val safeUrl = MarkdownLinks.safeExternalUrl(src.url)
                            if (safeUrl.isNotEmpty()) {
                                Text(
                                    text = src.title.ifBlank { src.url },
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        textDecoration = TextDecoration.Underline,
                                    ),
                                    color = colors.ink,
                                    modifier = Modifier.clickable { onOpenExternalUrl(safeUrl) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TurnStepRow(
    step: TurnStep,
    nowMs: Long,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenMcpSettings: ((String?) -> Unit)? = null,
    onRetryMcp: (() -> Unit)? = null,
    onOpenAgentThread: ((String) -> Unit)? = null,
) {
    val stepAgent = step.activity?.agent
    if (step.kind == "agent" && stepAgent != null) {
        val elapsedMs = step.durationMs ?: if (step.status == "running") {
            parseEpochMs(step.startedAt)?.let { (nowMs - it).coerceAtLeast(0L) }
        } else {
            null
        }
        SubagentStepCard(
            agent = stepAgent,
            errorCode = step.errorCode,
            elapsedMs = elapsedMs,
            onClick = if (stepAgent.sessionId.isNotBlank() && onOpenAgentThread != null) {
                { onOpenAgentThread(stepAgent.sessionId) }
            } else {
                null
            },
        )
        return
    }
    val colors = PaTheme.colors
    val presentation = stepPresentation(step.kind)
    val activity = step.activity
    val mcp = activity?.mcp
    val baseLabel = when {
        !mcp?.name.isNullOrBlank() && !mcp?.tool.isNullOrBlank() -> "${mcp!!.name} · ${mcp.tool}"
        else -> TOOL_LABELS[activity?.tool.orEmpty()] ?: activity?.skillStage ?: presentation.defaultLabel
    }
    val label = if (!activity?.retryOf.isNullOrBlank()) "${baseLabel}重试" else baseLabel
    val stateLabel = mcpStepStateLabel(step)
    val elapsedMs = step.durationMs ?: if (step.status == "running") {
        parseEpochMs(step.startedAt)?.let { (nowMs - it).coerceAtLeast(0L) }
    } else {
        null
    }
    val returnedCount = activity?.returnedCount
    val usedCount = activity?.usedCount
    val countLabel = when {
        step.kind == "web_search" && returnedCount != null ->
            "返回 ${formatQuantity(returnedCount)} 条"
        step.kind == "web_fetch" && activity?.result == "ok" ->
            "已读取正文"
        usedCount != null ->
            "${formatQuantity(usedCount)} 条提交给回答模型"
        else -> ""
    }
    val failureText = stepFailureMessage(step.errorCode)
    val retryAtMs = parseEpochMs(mcp?.retryAt)
    val retryLocked = retryAtMs != null && retryAtMs > nowMs
    val showMcpManageAction = onOpenMcpSettings != null && step.errorCode in MCP_SETTINGS_ERROR_CODES
    val showMcpRetryAction = onRetryMcp != null && step.errorCode?.startsWith("MCP_") == true

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Icon(
            imageVector = presentation.icon,
            contentDescription = null,
            tint = if (step.status == "failed") colors.danger else colors.secondary,
            modifier = Modifier
                .padding(top = 2.dp)
                .size(14.dp),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodySmall,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.ink,
                )
                Text(
                    text = stateLabel,
                    style = MaterialTheme.typography.labelMedium,
                    color = if (step.status == "failed" || step.errorCode == "TURN_CANCELLED") {
                        colors.danger
                    } else {
                        colors.secondary
                    },
                )
                if (countLabel.isNotEmpty()) {
                    Text(
                        text = countLabel,
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.secondary,
                    )
                }
                if (elapsedMs != null) {
                    Text(
                        text = formatDurationMs(elapsedMs),
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.secondary,
                    )
                }
            }
            if (failureText.isNotEmpty()) {
                Text(text = failureText, style = MaterialTheme.typography.bodySmall, color = colors.danger)
            }
            if (!mcp?.mode.isNullOrBlank()) {
                val modeMeta = buildString {
                    append(if (mcp!!.mode == "auto") "自动匹配" else "手动选择")
                    mcp.resultCount?.let { count ->
                        append(" · 返回 ")
                        append(formatQuantity(count))
                        append(" 条")
                    }
                }
                Text(text = modeMeta, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            }
            if (retryLocked) {
                Text(
                    text = "可于 ${RETRY_AT_FORMATTER.format(Instant.ofEpochMilli(retryAtMs!!))} 后重试",
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = colors.secondary,
                )
            }
            if (showMcpManageAction || showMcpRetryAction) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.padding(top = 2.dp),
                ) {
                    if (showMcpManageAction) {
                        StepActionChip(
                            label = if (step.errorCode == "MCP_AUTH_FAILED") "更新凭证" else "管理连接",
                            enabled = true,
                            onClick = { onOpenMcpSettings?.invoke(mcp?.connectionId) },
                        )
                    }
                    if (showMcpRetryAction) {
                        StepActionChip(
                            label = "重新查询",
                            enabled = !retryLocked,
                            onClick = { onRetryMcp?.invoke() },
                        )
                    }
                }
            }
            activity?.sourceRange?.takeIf { it.isNotBlank() }?.let {
                Text(text = it, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            }
            activity?.visualModel?.takeIf { it.isNotBlank() }?.let {
                Text(text = it, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            }
            activity?.resultSummary?.takeIf { it.isNotBlank() }?.let {
                Text(text = it, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            }
            if (step.kind == "reasoning" && !step.summary.isNullOrBlank()) {
                SelectionContainer(modifier = Modifier.fillMaxWidth()) {
                    Text(
                        text = step.summary!!,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
            }
            if (activity?.beforeTokens != null && activity.afterTokens != null) {
                Text(
                    text = "估算 ${formatQuantity(activity.beforeTokens!!)} → ${formatQuantity(activity.afterTokens!!)} token",
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = colors.secondary,
                )
            }
            val sources = activity?.sources.orEmpty()
            if (sources.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    sources.forEach { source ->
                        val external = MarkdownLinks.safeExternalUrl(source.url)
                        Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                            val title = source.title.ifBlank { source.url }
                            when {
                                !source.snapshotId.isNullOrBlank() -> Text(
                                    text = title,
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        textDecoration = TextDecoration.Underline,
                                    ),
                                    color = colors.ink,
                                    modifier = Modifier.clickable { onOpenWebSnapshot(source) },
                                )
                                external.isNotEmpty() -> Text(
                                    text = title,
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        textDecoration = TextDecoration.Underline,
                                    ),
                                    color = colors.ink,
                                    modifier = Modifier.clickable { onOpenExternalUrl(external) },
                                )
                                else -> Text(
                                    text = title,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.ink,
                                )
                            }
                            if (!source.kind.isNullOrBlank()) {
                                val meta = buildString {
                                    append(if (source.kind == "page_body") "页面正文" else "搜索摘要")
                                    if (source.clipped == true) append("，抓取时已截断")
                                    if (source.excerpted == true) append("，采用选段")
                                    if (!source.fetchedAt.isNullOrBlank() && step.kind == "web_evidence") {
                                        parseEpochMs(source.fetchedAt)?.let { ts ->
                                            append("，")
                                            append(FETCHED_AT_FORMATTER.format(Instant.ofEpochMilli(ts)))
                                        }
                                    }
                                }
                                Text(
                                    text = meta,
                                    style = MaterialTheme.typography.labelMedium,
                                    color = colors.secondary,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SubagentStepCard(
    agent: TurnStepAgent,
    errorCode: String?,
    elapsedMs: Long?,
    onClick: (() -> Unit)?,
) {
    val colors = PaTheme.colors
    val (pillBg, pillFg) = when (agent.status) {
        "running", "queued" -> colors.accentSoft to colors.ink
        "waiting_confirmation", "stopping" -> colors.warning.copy(alpha = 0.14f) to colors.warning
        "failed" -> colors.dangerSurface to colors.danger
        else -> colors.surface to colors.secondary
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.control)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = Icons.Outlined.SmartToy,
                contentDescription = null,
                tint = if (agent.status == "failed") colors.danger else colors.ink,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = agent.name.ifBlank { "子 Agent" },
                style = MaterialTheme.typography.bodySmall,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (agent.version > 1) {
                Text(
                    text = "v${agent.version}",
                    style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                    color = colors.secondary,
                )
            }
            Box(
                modifier = Modifier
                    .clip(PaShapeTokens.pill)
                    .background(pillBg)
                    .border(1.dp, colors.divider, PaShapeTokens.pill)
                    .padding(horizontal = 6.dp, vertical = 1.dp),
            ) {
                Text(
                    text = agentStatusLabel(agent.status),
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Medium,
                    color = pillFg,
                    maxLines = 1,
                )
            }
            if (elapsedMs != null) {
                Text(
                    text = formatDurationMs(elapsedMs),
                    style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                    color = colors.secondary,
                    maxLines = 1,
                )
            }
            if (onClick != null) {
                Icon(
                    imageVector = Icons.Outlined.ChevronRight,
                    contentDescription = "查看子 Agent 详情",
                    tint = colors.secondary,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
        if (agent.goal.isNotBlank()) {
            Text(
                text = agent.goal,
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (!errorCode.isNullOrBlank() && agent.status == "failed") {
            Text(
                text = agentErrorMessage(errorCode),
                style = MaterialTheme.typography.labelSmall,
                color = colors.danger,
            )
        }
    }
}

@Composable
private fun StepActionChip(
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Text(
        text = label,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.Medium,
        color = if (enabled) colors.ink else colors.secondary.copy(alpha = 0.45f),
        modifier = Modifier
            .clip(PaShapeTokens.control)
            .background(colors.surface)
            .border(1.dp, if (enabled) colors.controlBorder else colors.divider, PaShapeTokens.control)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 4.dp),
    )
}
