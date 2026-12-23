package com.personalagent.feature.chat

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.Close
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.ConversationDetail
import com.personalagent.core.model.McpConfirmationCall
import com.personalagent.core.model.Message
import com.personalagent.core.network.McpRepository
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

private val PRETTY_JSON = Json { prettyPrint = true }

fun findPendingMcpConfirmation(detail: ConversationDetail?): Message? {
    if (detail == null || detail.conversation.archived || detail.scheduledExecution == true) return null
    val latest = detail.messages
        .filter { it.scheduledRunId.isNullOrBlank() && it.role == "assistant" }
        .lastOrNull() ?: return null
    if (latest.status != "completed") return null
    val hasPending = latest.steps.orEmpty().any { it.activity?.mcp?.confirmation == "pending" }
    return if (hasPending) latest else null
}

fun formatMcpArgumentsJson(arguments: JsonObject): String = runCatching {
    PRETTY_JSON.encodeToString(JsonObject.serializer(), arguments)
}.getOrElse { arguments.toString() }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun McpConfirmationBarAndSheet(
    conversationId: String,
    turnId: String,
    reloadKey: Int,
    mcpRepository: McpRepository,
    autoOpen: Boolean,
    available: Boolean,
    onDecide: suspend (String) -> String?,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    var retryCounter by remember(conversationId, turnId) { mutableIntStateOf(0) }
    var loading by remember(conversationId, turnId) { mutableStateOf(true) }
    var calls by remember(conversationId, turnId) { mutableStateOf<List<McpConfirmationCall>?>(null) }
    var allowConversation by remember(conversationId, turnId) { mutableStateOf(false) }
    var loadError by remember(conversationId, turnId) { mutableStateOf<String?>(null) }
    var isStale by remember(conversationId, turnId) { mutableStateOf(false) }
    var sheetOpen by remember(conversationId, turnId) { mutableStateOf(false) }
    var autoOpenedOnce by remember(conversationId, turnId) { mutableStateOf(false) }

    LaunchedEffect(conversationId, turnId, reloadKey, retryCounter) {
        loading = true
        loadError = null
        isStale = false
        mcpRepository.getConfirmation(conversationId, turnId)
            .onSuccess { response ->
                calls = response.calls
                allowConversation = response.allowConversation
                if (response.calls.isEmpty()) {
                    sheetOpen = false
                }
            }
            .onFailure { failure ->
                calls = null
                sheetOpen = false
                isStale = failure is ApiException && failure.code == "MCP_CONFIRMATION_STALE"
                loadError = failure.message ?: "无法读取 MCP 调用确认信息。"
            }
        loading = false
    }

    val loadedCalls = calls.orEmpty()
    LaunchedEffect(turnId, loadedCalls, autoOpen, available) {
        if (autoOpen && available && loadedCalls.isNotEmpty() && !autoOpenedOnce) {
            autoOpenedOnce = true
            sheetOpen = true
        }
    }

    when {
        loading -> {
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .clip(PaShapeTokens.panel)
                    .background(colors.rail)
                    .border(1.dp, colors.controlBorder, PaShapeTokens.panel)
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(15.dp),
                    strokeWidth = 2.dp,
                    color = colors.ink,
                )
                Text(
                    text = "正在读取 MCP 调用确认信息…",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
        }
        !loadError.isNullOrBlank() -> {
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .clip(PaShapeTokens.panel)
                    .background(colors.dangerSurface)
                    .border(1.dp, colors.danger.copy(alpha = 0.3f), PaShapeTokens.panel)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = loadError!!,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.danger,
                    modifier = Modifier.weight(1f),
                )
                if (!isStale) {
                    Text(
                        text = "重试",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.danger,
                        modifier = Modifier
                            .clip(PaShapeTokens.xs)
                            .clickable { retryCounter++ }
                            .padding(horizontal = 6.dp, vertical = 4.dp),
                    )
                }
            }
        }
        loadedCalls.isNotEmpty() -> {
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
                    imageVector = Icons.Outlined.Cable,
                    contentDescription = null,
                    tint = colors.ink,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = "请确认 ${loadedCalls.size} 项外部 MCP 工具调用",
                    style = MaterialTheme.typography.bodySmall,
                    fontWeight = FontWeight.Medium,
                    color = colors.ink,
                    modifier = Modifier.weight(1f),
                )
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
                        text = "查看确认",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.onAccent,
                    )
                }
            }
        }
    }

    if (sheetOpen && loadedCalls.isNotEmpty()) {
        McpConfirmationModalSheet(
            turnId = turnId,
            calls = loadedCalls,
            allowConversation = allowConversation,
            available = available,
            onDecide = { decision ->
                val error = onDecide(decision)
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
private fun McpConfirmationModalSheet(
    turnId: String,
    calls: List<McpConfirmationCall>,
    allowConversation: Boolean,
    available: Boolean,
    onDecide: suspend (String) -> String?,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var submittingDecision by remember(turnId) { mutableStateOf<String?>(null) }
    var submitError by remember(turnId) { mutableStateOf<String?>(null) }
    val submitting = submittingDecision != null

    fun submit(decision: String) {
        if (!available || submitting) return
        submittingDecision = decision
        submitError = null
        scope.launch {
            val error = onDecide(decision)
            if (error != null) {
                submitError = error
            }
            submittingDecision = null
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!submitting) onDismiss() },
        sheetState = sheetState,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(start = 16.dp, end = 16.dp, bottom = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "确认 MCP 调用",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                IconButton(onClick = { if (!submitting) onDismiss() }, enabled = !submitting) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭确认弹窗",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Text(
                text = "工具由外部自定义服务执行，实际行为由对方服务决定。确认后会将以下参数发送给对应服务。",
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
            )

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 380.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                calls.forEach { call ->
                    val prettyArgs = remember(call) { formatMcpArgumentsJson(call.arguments) }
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
                            text = "${call.name} · ${call.tool}",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                        )
                        if (call.target.isNotBlank()) {
                            Text(
                                text = call.target,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 180.dp)
                                .clip(PaShapeTokens.control)
                                .background(colors.surface)
                                .border(1.dp, colors.divider, PaShapeTokens.control)
                                .verticalScroll(rememberScrollState())
                                .horizontalScroll(rememberScrollState())
                                .padding(8.dp),
                        ) {
                            SelectionContainer {
                                Text(
                                    text = prettyArgs,
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontFamily = FontFamily.Monospace,
                                        fontSize = 12.sp,
                                    ),
                                    color = colors.ink,
                                )
                            }
                        }
                    }
                }
            }

            submitError?.let {
                PaBanner(text = it, tone = BannerTone.Error)
            }

            HorizontalDivider(color = colors.divider)

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PaSecondaryButton(
                    text = if (submittingDecision == "skip") "正在跳过…" else "跳过",
                    onClick = { submit("skip") },
                    enabled = available && !submitting,
                    modifier = Modifier.weight(1f),
                )
                PaPrimaryButton(
                    text = if (submittingDecision == "allow") "正在执行…" else "允许本次",
                    onClick = { submit("allow") },
                    enabled = available && !submitting,
                    loading = submittingDecision == "allow",
                    modifier = Modifier.weight(1f),
                )
            }
            if (allowConversation) {
                PaSecondaryButton(
                    text = if (submittingDecision == "allow_conversation") "正在提交…" else "允许，本会话不再询问",
                    enabled = available && !submitting,
                    onClick = { submit("allow_conversation") },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}
