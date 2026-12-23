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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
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

@Composable
fun AgentMcpConfirmationsPanel(
    conversationId: String,
    turnId: String,
    revision: Int,
    mcpRepository: McpRepository,
    expandRequestNonce: Int = 0,
    onPendingCountChanged: (Int) -> Unit = {},
    onDecide: suspend (callId: String, decision: String) -> String?,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    var calls by remember(conversationId, turnId) { mutableStateOf<List<AgentMcpConfirmationCall>>(emptyList()) }
    var allowConversation by remember(conversationId, turnId) { mutableStateOf(false) }
    var handledIds by remember(conversationId, turnId) { mutableStateOf<Set<String>>(emptySet()) }
    var autoExpandedIds by remember(conversationId, turnId) { mutableStateOf<Set<String>>(emptySet()) }
    var loadError by remember(conversationId, turnId) { mutableStateOf<String?>(null) }
    var retryCounter by remember(conversationId, turnId) { mutableIntStateOf(0) }
    var expanded by remember(conversationId, turnId) { mutableStateOf(true) }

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
                        allowConversation = response.allowConversation
                        val liveIds = response.calls.mapTo(mutableSetOf()) { it.id }
                        handledIds = handledIds.filterTo(mutableSetOf()) { it in liveIds }
                        autoExpandedIds = autoExpandedIds.filterTo(mutableSetOf()) { it in liveIds }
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
    LaunchedEffect(pending) {
        val pendingIds = pending.map { it.id }
        if (shouldAutoOpenAgentConfirmations(pendingIds, autoExpandedIds, autoOpen = true)) {
            autoExpandedIds = autoExpandedIds + pendingIds
            expanded = true
        }
    }
    LaunchedEffect(expandRequestNonce) {
        if (expandRequestNonce <= 0) return@LaunchedEffect
        expanded = true
        if (pending.isNotEmpty()) {
            autoExpandedIds = autoExpandedIds + pending.map { it.id }
        } else {
            retryCounter++
        }
    }

    if (pending.isEmpty() && loadError.isNullOrBlank()) return

    val firstCall = pending.firstOrNull()
    val collapsedSummary = when {
        !loadError.isNullOrBlank() && pending.isEmpty() -> loadError!!
        pending.size == 1 && firstCall != null -> "${firstCall.agent} · ${firstCall.tool}"
        firstCall != null -> "${firstCall.agent} · ${firstCall.tool} 等 ${pending.size} 项"
        else -> ""
    }
    val maxListHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.42f).coerceIn(180.dp, 320.dp)
    val errorOnly = pending.isEmpty() && !loadError.isNullOrBlank()

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clip(PaShapeTokens.panel)
            .background(if (errorOnly) colors.dangerSurface else colors.surface)
            .border(
                width = 1.dp,
                color = if (errorOnly) colors.danger.copy(alpha = 0.3f) else colors.controlBorder,
                shape = PaShapeTokens.panel,
            )
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PaShapeTokens.xs)
                .clickable {
                    if (errorOnly) {
                        retryCounter++
                    } else {
                        expanded = !expanded
                    }
                }
                .padding(vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.Outlined.Cable,
                contentDescription = null,
                tint = if (errorOnly) colors.danger else colors.ink,
                modifier = Modifier.size(16.dp),
            )
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = if (pending.isNotEmpty()) "确认本轮 MCP 调用 (${pending.size})" else "MCP 确认加载失败",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = if (errorOnly) colors.danger else colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!expanded && collapsedSummary.isNotBlank()) {
                    Text(
                        text = collapsedSummary,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (!errorOnly) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = if (expanded) "收起" else "展开",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.secondary,
                    )
                    Icon(
                        imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                        contentDescription = if (expanded) "收起确认面板" else "展开确认面板",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }

        if (expanded || errorOnly) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = maxListHeight)
                    .verticalScroll(rememberScrollState()),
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
                        allowConversation = allowConversation,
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

@Composable
private fun AgentMcpConfirmationCard(
    call: AgentMcpConfirmationCall,
    allowConversation: Boolean,
    onDecide: suspend (String) -> String?,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    var submittingDecision by remember(call.id) { mutableStateOf<String?>(null) }
    var submitError by remember(call.id) { mutableStateOf<String?>(null) }
    val submitting = submittingDecision != null

    fun submit(decision: String) {
        if (submitting) return
        submittingDecision = decision
        submitError = null
        scope.launch {
            val err = onDecide(decision)
            if (err != null) {
                submitError = err
            }
            submittingDecision = null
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
                .heightIn(max = 120.dp)
                .clip(PaShapeTokens.xs)
                .background(colors.surface)
                .border(1.dp, colors.divider, PaShapeTokens.xs)
                .padding(8.dp)
                .verticalScroll(rememberScrollState())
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
                text = if (submittingDecision == "allow") "正在提交…" else "允许本次",
                enabled = !submitting,
                loading = submittingDecision == "allow",
                onClick = { submit("allow") },
                modifier = Modifier.weight(1f),
            )
        }
        if (allowConversation) {
            PaSecondaryButton(
                text = if (submittingDecision == "allow_conversation") "正在提交…" else "允许，本会话不再询问",
                enabled = !submitting,
                onClick = { submit("allow_conversation") },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}
