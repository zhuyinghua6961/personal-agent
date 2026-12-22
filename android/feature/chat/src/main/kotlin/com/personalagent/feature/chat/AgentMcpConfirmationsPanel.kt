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
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AgentMcpConfirmationCall
import com.personalagent.core.model.shouldAutoOpenAgentConfirmations
import com.personalagent.core.network.McpRepository
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

private val AGENT_MCP_PRETTY_JSON = Json { prettyPrint = true }

private fun formatAgentMcpArguments(arguments: JsonElement): String = runCatching {
    AGENT_MCP_PRETTY_JSON.encodeToString(JsonElement.serializer(), arguments)
}.getOrElse { arguments.toString() }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentMcpConfirmationsPanel(
    conversationId: String,
    turnId: String,
    revision: Int,
    mcpRepository: McpRepository,
    autoOpen: Boolean,
    openRequestNonce: Int = 0,
    onPendingCountChanged: (Int) -> Unit = {},
    onDecide: suspend (callId: String, decision: String) -> String?,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    var calls by remember(conversationId, turnId) { mutableStateOf<List<AgentMcpConfirmationCall>>(emptyList()) }
    var handledIds by remember(conversationId, turnId) { mutableStateOf<Set<String>>(emptySet()) }
    var autoOpenedIds by remember(conversationId, turnId) { mutableStateOf<Set<String>>(emptySet()) }
    var loadError by remember(conversationId, turnId) { mutableStateOf<String?>(null) }
    var retryCounter by remember(conversationId, turnId) { mutableIntStateOf(0) }
    var sheetOpen by remember(conversationId, turnId) { mutableStateOf(false) }

    val triggers = remember(conversationId, turnId) { Channel<Unit>(Channel.CONFLATED) }

    LaunchedEffect(conversationId, turnId, revision, retryCounter) {
        triggers.trySend(Unit)
    }

    LaunchedEffect(conversationId, turnId) {
        try {
            var firstFetch = true
            for (signal in triggers) {
                if (!firstFetch) {
                    delay(200L)
                    while (triggers.tryReceive().isSuccess) {
                        // Coalesce bursty confirmation updates without cancelling in-flight HTTP calls.
                    }
                }
                firstFetch = false
                mcpRepository.listAgentConfirmations(conversationId, turnId)
                    .onSuccess { response ->
                        calls = response.calls
                        val liveIds = response.calls.mapTo(mutableSetOf()) { it.id }
                        handledIds = handledIds.filterTo(mutableSetOf()) { it in liveIds }
                        autoOpenedIds = autoOpenedIds.filterTo(mutableSetOf()) { it in liveIds }
                        loadError = null
                    }
                    .onFailure { err ->
                        loadError = err.message ?: "无法读取本轮 MCP 确认信息。"
                    }
            }
        } finally {
            triggers.close()
        }
    }

    val pending = remember(calls, handledIds) {
        calls.filterNot { it.id in handledIds }
    }
    LaunchedEffect(pending.size) {
        onPendingCountChanged(pending.size)
    }
    DisposableEffect(conversationId, turnId) {
        onDispose { onPendingCountChanged(0) }
    }
    LaunchedEffect(pending, autoOpen) {
        val pendingIds = pending.map { it.id }
        if (shouldAutoOpenAgentConfirmations(pendingIds, autoOpenedIds, autoOpen)) {
            autoOpenedIds = autoOpenedIds + pendingIds
            sheetOpen = true
        }
    }
    LaunchedEffect(openRequestNonce) {
        if (openRequestNonce <= 0) return@LaunchedEffect
        if (pending.isNotEmpty()) {
            autoOpenedIds = autoOpenedIds + pending.map { it.id }
            sheetOpen = true
        } else {
            retryCounter++
        }
    }
    LaunchedEffect(pending.isEmpty(), loadError) {
        if (pending.isEmpty() && loadError.isNullOrBlank()) {
            sheetOpen = false
        }
    }

    if (pending.isEmpty() && loadError.isNullOrBlank()) return

    val firstCall = pending.firstOrNull()
    val subtitle = when {
        !loadError.isNullOrBlank() -> loadError!!
        pending.size == 1 && firstCall != null -> "${firstCall.agent} · ${firstCall.tool}"
        firstCall != null -> "${firstCall.agent} · ${firstCall.tool} 等 ${pending.size} 项"
        else -> ""
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(PaShapeTokens.panel)
            .background(if (pending.isEmpty() && !loadError.isNullOrBlank()) colors.dangerSurface else colors.surface)
            .border(
                width = 1.dp,
                color = if (pending.isEmpty() && !loadError.isNullOrBlank()) colors.danger.copy(alpha = 0.3f) else colors.controlBorder,
                shape = PaShapeTokens.panel,
            )
            .clickable {
                if (pending.isNotEmpty()) {
                    sheetOpen = true
                } else {
                    retryCounter++
                }
            }
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            imageVector = Icons.Outlined.Cable,
            contentDescription = null,
            tint = if (pending.isEmpty() && !loadError.isNullOrBlank()) colors.danger else colors.ink,
            modifier = Modifier.size(18.dp),
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = if (pending.isNotEmpty()) "待确认 MCP 调用 (${pending.size})" else "MCP 确认加载失败",
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
                color = if (pending.isEmpty() && !loadError.isNullOrBlank()) colors.danger else colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (subtitle.isNotBlank()) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (pending.isEmpty() && !loadError.isNullOrBlank()) colors.danger else colors.secondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Box(
            modifier = Modifier
                .clip(PaShapeTokens.pill)
                .background(if (pending.isNotEmpty()) colors.accent else colors.rail)
                .padding(horizontal = 12.dp, vertical = 6.dp),
        ) {
            Text(
                text = if (pending.isNotEmpty()) "查看" else "重试",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = if (pending.isNotEmpty()) colors.onAccent else colors.ink,
            )
        }
    }

    if (sheetOpen) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        val sheetMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.7f).coerceIn(280.dp, 580.dp)
        ModalBottomSheet(
            onDismissRequest = { sheetOpen = false },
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
                    Row(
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
                            text = "确认本轮 MCP 调用 (${pending.size})",
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.ink,
                        )
                    }
                    IconButton(onClick = { sheetOpen = false }) {
                        Icon(
                            imageVector = Icons.Outlined.Close,
                            contentDescription = "关闭确认面板",
                            tint = colors.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }

                HorizontalDivider(color = colors.divider)

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = sheetMaxHeight)
                        .verticalScroll(rememberScrollState())
                        .padding(bottom = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (!loadError.isNullOrBlank()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(PaShapeTokens.xs)
                                .background(colors.dangerSurface)
                                .border(1.dp, colors.danger.copy(alpha = 0.25f), PaShapeTokens.xs)
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = loadError!!,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.danger,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = "重试",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.danger,
                                modifier = Modifier
                                    .clip(PaShapeTokens.xs)
                                    .clickable { retryCounter++ }
                                    .padding(horizontal = 6.dp, vertical = 3.dp),
                            )
                        }
                    }

                    pending.forEach { call ->
                        AgentMcpConfirmationCard(
                            call = call,
                            onDecide = { decision ->
                                val err = onDecide(call.id, decision)
                                if (err == null) {
                                    handledIds = handledIds + call.id
                                }
                                err
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun AgentMcpConfirmationCard(
    call: AgentMcpConfirmationCall,
    onDecide: suspend (String) -> String?,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    var submitting by remember(call.id) { mutableStateOf(false) }
    var submitError by remember(call.id) { mutableStateOf<String?>(null) }

    fun submit(decision: String) {
        if (submitting) return
        submitting = true
        submitError = null
        scope.launch {
            val err = onDecide(decision)
            if (err != null) {
                submitError = err
            }
            submitting = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.control)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = "${call.agent} · ${call.source} · ${call.tool}",
            style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.SemiBold,
            color = colors.ink,
        )
        if (call.target.isNotBlank()) {
            Text(
                text = call.target,
                style = MaterialTheme.typography.labelSmall,
                color = colors.secondary,
            )
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PaShapeTokens.xs)
                .background(colors.surface)
                .border(1.dp, colors.divider, PaShapeTokens.xs)
                .padding(8.dp)
                .horizontalScroll(rememberScrollState()),
        ) {
            SelectionContainer {
                Text(
                    text = formatAgentMcpArguments(call.arguments),
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 16.sp,
                    ),
                    color = colors.ink,
                )
            }
        }
        if (!submitError.isNullOrBlank()) {
            Text(
                text = submitError!!,
                style = MaterialTheme.typography.bodySmall,
                color = colors.danger,
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PaSecondaryButton(
                text = "跳过",
                enabled = !submitting,
                onClick = { submit("skip") },
                modifier = Modifier.weight(1f),
            )
            PaPrimaryButton(
                text = if (submitting) "正在提交…" else "允许本次",
                enabled = !submitting,
                loading = submitting,
                onClick = { submit("allow") },
                modifier = Modifier.weight(1f),
            )
        }
    }
}
