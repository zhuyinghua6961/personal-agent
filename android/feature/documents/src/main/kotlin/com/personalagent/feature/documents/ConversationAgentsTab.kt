package com.personalagent.feature.documents

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.SmartToy
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaColors
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AgentActivity
import com.personalagent.core.model.AgentActivityPage
import com.personalagent.core.model.AgentArtifact
import com.personalagent.core.model.AgentListPage
import com.personalagent.core.model.AgentSessionSummary
import com.personalagent.core.model.AgentThreadTarget
import com.personalagent.core.model.activeAgentStep
import com.personalagent.core.model.agentActionLabel
import com.personalagent.core.model.agentErrorMessage
import com.personalagent.core.model.agentStatusLabel
import com.personalagent.core.model.agentThreadRevision
import com.personalagent.core.model.duplicateAdoptedReportIds
import com.personalagent.core.model.latestAgentProgress
import com.personalagent.core.model.mergeAgentSessions
import com.personalagent.core.ui.FileTypeBadge
import com.personalagent.core.ui.MarkdownContent
import com.personalagent.core.ui.filePresentation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import java.text.NumberFormat
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val AGENT_TIME_FORMATTER: DateTimeFormatter =
    DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault())

private val AGENT_PRETTY_JSON = Json { prettyPrint = true }

private val TERMINAL_AGENT_STATUSES = setOf("completed", "failed", "interrupted")

private fun parseAgentEpochMs(iso: String?): Long? {
    if (iso.isNullOrBlank()) return null
    return runCatching { Instant.parse(iso).toEpochMilli() }
        .recoverCatching { OffsetDateTime.parse(iso).toInstant().toEpochMilli() }
        .getOrNull()
}

private fun formatAgentTime(iso: String): String {
    val ms = parseAgentEpochMs(iso) ?: return iso
    return AGENT_TIME_FORMATTER.format(Instant.ofEpochMilli(ms))
}

private fun formatAgentDurationMs(ms: Long): String {
    val safe = ms.coerceAtLeast(0L)
    return if (safe < 1000L) {
        "${NumberFormat.getIntegerInstance(Locale.CHINA).format(safe)} 毫秒"
    } else {
        val nf = NumberFormat.getNumberInstance(Locale.CHINA).apply { maximumFractionDigits = 1 }
        "${nf.format(safe / 1000.0)} 秒"
    }
}

private fun formatAgentReportJson(element: JsonElement): String = runCatching {
    AGENT_PRETTY_JSON.encodeToString(JsonElement.serializer(), element)
}.getOrElse { element.toString() }

private fun agentStatusTone(status: String, colors: PaColors): Pair<Color, Color> = when (status) {
    "running", "queued" -> colors.accentSoft to colors.ink
    "waiting_confirmation", "stopping" -> colors.warning.copy(alpha = 0.14f) to colors.warning
    "failed" -> colors.dangerSurface to colors.danger
    "interrupted" -> colors.rail to colors.secondary
    "completed" -> colors.rail to colors.secondary
    else -> colors.rail to colors.secondary
}

private fun activityDotColor(item: AgentActivity, isActive: Boolean, colors: PaColors): Color = when {
    !item.errorCode.isNullOrBlank() || item.kind == "failed" -> colors.danger
    isActive || item.kind == "tool.confirmation" -> colors.accent
    item.kind == "completed" || item.kind == "report.adopted" || item.kind == "skill.published" -> colors.success
    else -> colors.secondary.copy(alpha = 0.65f)
}

internal class AgentsTabNavState(
    initialTarget: AgentThreadTarget?,
) {
    var openedSessionId by mutableStateOf(initialTarget?.sessionId)
    var targetActivityId by mutableStateOf(initialTarget?.activityId?.takeIf { it.isNotBlank() })
    var historyBefore by mutableStateOf<String?>(null)
    var listCursorStack by mutableStateOf<List<String>>(emptyList())

    val currentListBefore: String? get() = listCursorStack.lastOrNull()

    fun openTarget(target: AgentThreadTarget) {
        openedSessionId = target.sessionId
        targetActivityId = target.activityId?.takeIf { it.isNotBlank() }
        historyBefore = null
    }

    fun openSession(sessionId: String) {
        openedSessionId = sessionId
        targetActivityId = null
        historyBefore = null
    }

    fun backToList() {
        openedSessionId = null
        targetActivityId = null
        historyBefore = null
    }
}

@Composable
internal fun ConversationAgentsTab(
    conversationId: String,
    agentGlobalRevision: Int,
    agentSessionRevisions: Map<String, Int>,
    livePage: AgentListPage?,
    liveLoading: Boolean,
    liveError: String?,
    navState: AgentsTabNavState,
    onRetryLive: () -> Unit,
    onLoadAgentPage: suspend (before: String?) -> Result<AgentListPage>,
    onLoadAgentDetail: suspend (sessionId: String, before: String?, at: String?) -> Result<AgentActivityPage>,
    onOpenArtifact: (AgentArtifact) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val sheetMaxHeight = (LocalConfiguration.current.screenHeightDp.dp * 0.72f).coerceIn(300.dp, 680.dp)
    val listBefore = navState.currentListBefore

    var historyPage by remember(conversationId) { mutableStateOf<AgentListPage?>(null) }
    var historyLoadedCursor by remember(conversationId) { mutableStateOf<String?>(null) }
    var historyLoading by remember(conversationId) { mutableStateOf(false) }
    var historyError by remember(conversationId) { mutableStateOf<String?>(null) }
    var historyRetry by remember(conversationId) { mutableIntStateOf(0) }

    LaunchedEffect(conversationId, listBefore, historyRetry) {
        val cursor = listBefore ?: run {
            historyLoading = false
            historyError = null
            return@LaunchedEffect
        }
        historyLoading = true
        historyError = null
        onLoadAgentPage(cursor)
            .onSuccess { page ->
                historyPage = page
                historyLoadedCursor = cursor
                historyError = null
            }
            .onFailure { err ->
                historyError = err.message ?: "无法加载子 Agent。"
            }
        historyLoading = false
    }

    val currentPage = if (listBefore != null) {
        historyPage.takeIf { historyLoadedCursor == listBefore || historyLoading }
    } else {
        livePage
    }
    val currentError = if (listBefore != null) historyError else liveError
    val currentLoading = if (listBefore != null) historyLoading else liveLoading
    val mergedAgents = remember(livePage, currentPage) {
        mergeAgentSessions(
            active = livePage?.active.orEmpty(),
            items = currentPage?.items.orEmpty(),
        )
    }

    val openedSessionId = navState.openedSessionId
    if (openedSessionId != null) {
        AgentThreadView(
            conversationId = conversationId,
            sessionId = openedSessionId,
            fallbackSession = mergedAgents.firstOrNull { it.sessionId == openedSessionId },
            threadRevision = agentThreadRevision(
                sessionId = openedSessionId,
                globalRevision = agentGlobalRevision,
                sessionRevisions = agentSessionRevisions,
            ),
            historyBefore = navState.historyBefore,
            targetActivityId = navState.targetActivityId,
            maxHeight = sheetMaxHeight,
            onBack = navState::backToList,
            onLoadOlder = { cursor ->
                navState.historyBefore = cursor
                navState.targetActivityId = null
            },
            onReturnLatest = {
                navState.historyBefore = null
                navState.targetActivityId = null
            },
            onLoadDetail = onLoadAgentDetail,
            onOpenArtifact = onOpenArtifact,
            onOpenExternalUrl = onOpenExternalUrl,
            modifier = modifier,
        )
        return
    }

    LazyColumn(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 220.dp, max = sheetMaxHeight),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (!currentError.isNullOrBlank()) {
            item(key = "agents-error") {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    PaBanner(text = currentError, tone = BannerTone.Error)
                    PaSecondaryButton(
                        text = "重试",
                        onClick = {
                            if (listBefore != null) historyRetry++ else onRetryLive()
                        },
                    )
                }
            }
        }

        if (currentPage == null && currentLoading && currentError.isNullOrBlank()) {
            item(key = "agents-loading") {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.padding(vertical = 12.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                    Text(
                        text = "正在加载子 Agent…",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
            }
        } else if (currentPage != null && mergedAgents.isEmpty() && currentError.isNullOrBlank()) {
            item(key = "agents-empty") {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier.padding(vertical = 10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.SmartToy,
                        contentDescription = null,
                        tint = colors.secondary,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "此对话暂无子 Agent。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
            }
        } else {
            items(mergedAgents, key = { it.sessionId }) { agent ->
                AgentSessionRow(
                    agent = agent,
                    onClick = { navState.openSession(agent.sessionId) },
                )
            }
        }

        if (navState.listCursorStack.isNotEmpty() || currentPage?.nextCursor != null) {
            item(key = "agents-pagination") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 4.dp, bottom = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (navState.listCursorStack.size > 1) {
                        PaSecondaryButton(
                            text = "上一页",
                            enabled = !currentLoading,
                            onClick = { navState.listCursorStack = navState.listCursorStack.dropLast(1) },
                        )
                    }
                    if (navState.listCursorStack.isNotEmpty()) {
                        PaSecondaryButton(
                            text = "第一页",
                            enabled = !currentLoading,
                            onClick = { navState.listCursorStack = emptyList() },
                        )
                    }
                    currentPage?.nextCursor?.let { next ->
                        PaSecondaryButton(
                            text = if (currentLoading) "加载中…" else "下一页",
                            enabled = !currentLoading,
                            onClick = { navState.listCursorStack = navState.listCursorStack + next },
                        )
                    }
                }
            }
        } else {
            item(key = "agents-bottom-spacer") {
                Spacer(modifier = Modifier.height(12.dp))
            }
        }
    }
}

@Composable
private fun AgentSessionRow(
    agent: AgentSessionSummary,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(28.dp)
                .clip(CircleShape)
                .background(colors.surface)
                .border(1.dp, colors.divider, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.Outlined.SmartToy,
                contentDescription = null,
                tint = if (agent.status == "failed") colors.danger else colors.ink,
                modifier = Modifier.size(16.dp),
            )
        }
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = agent.name.ifBlank { "子 Agent" },
                    style = MaterialTheme.typography.bodyMedium,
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
        }
        AgentStatusPill(status = agent.status)
        Icon(
            imageVector = Icons.Outlined.ChevronRight,
            contentDescription = null,
            tint = colors.secondary,
            modifier = Modifier.size(16.dp),
        )
    }
}

@Composable
private fun AgentStatusPill(status: String) {
    val colors = PaTheme.colors
    val (bg, fg) = agentStatusTone(status, colors)
    Box(
        modifier = Modifier
            .clip(PaShapeTokens.pill)
            .background(bg)
            .border(1.dp, colors.divider, PaShapeTokens.pill)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Text(
            text = agentStatusLabel(status),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Medium,
            color = fg,
            maxLines = 1,
        )
    }
}

@Composable
private fun AgentThreadView(
    conversationId: String,
    sessionId: String,
    fallbackSession: AgentSessionSummary?,
    threadRevision: Int,
    historyBefore: String?,
    targetActivityId: String?,
    maxHeight: androidx.compose.ui.unit.Dp,
    onBack: () -> Unit,
    onLoadOlder: (String) -> Unit,
    onReturnLatest: () -> Unit,
    onLoadDetail: suspend (sessionId: String, before: String?, at: String?) -> Result<AgentActivityPage>,
    onOpenArtifact: (AgentArtifact) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    var detail by remember(conversationId, sessionId) { mutableStateOf<AgentActivityPage?>(null) }
    var loading by remember(conversationId, sessionId) { mutableStateOf(true) }
    var error by remember(conversationId, sessionId) { mutableStateOf<String?>(null) }
    var retry by remember(conversationId, sessionId, historyBefore, targetActivityId) { mutableIntStateOf(0) }
    var scrolledToTarget by remember(conversationId, sessionId, targetActivityId) { mutableStateOf<String?>(null) }
    var followBottom by remember(conversationId, sessionId, historyBefore, targetActivityId) {
        mutableStateOf(historyBefore == null && targetActivityId == null)
    }

    val isLiveMode = historyBefore == null && targetActivityId == null

    val triggers = remember(conversationId, sessionId, historyBefore, targetActivityId) {
        Channel<Unit>(Channel.CONFLATED)
    }
    var lastObservedRevision by remember(conversationId, sessionId, historyBefore, targetActivityId) {
        mutableIntStateOf(threadRevision)
    }
    var lastObservedRetry by remember(conversationId, sessionId, historyBefore, targetActivityId) {
        mutableIntStateOf(retry)
    }

    LaunchedEffect(conversationId, sessionId, historyBefore, targetActivityId, threadRevision, retry) {
        val revisionChanged = threadRevision != lastObservedRevision
        val retryChanged = retry != lastObservedRetry
        lastObservedRevision = threadRevision
        lastObservedRetry = retry
        if (retryChanged || (isLiveMode && revisionChanged)) {
            triggers.trySend(Unit)
        }
    }

    // Coalescing, non-cancelling loader: never cancels an in-flight HTTP call on rapid SSE bursts,
    // and never auto-reloads history pages or unrelated sessions.
    LaunchedEffect(conversationId, sessionId, historyBefore, targetActivityId) {
        triggers.trySend(Unit)
        try {
            var firstFetch = true
            for (signal in triggers) {
                if (!firstFetch) {
                    delay(250L)
                    while (triggers.tryReceive().isSuccess) {
                        // Coalesce bursty events into one refresh after the current fetch finishes.
                    }
                }
                firstFetch = false
                if (detail == null) loading = true
                onLoadDetail(sessionId, historyBefore, if (historyBefore == null) targetActivityId else null)
                    .onSuccess { page ->
                        detail = page
                        error = null
                    }
                    .onFailure { err ->
                        error = err.message ?: "无法加载子线程。"
                    }
                loading = false
            }
        } finally {
            triggers.close()
        }
    }

    val currentSession = detail?.session ?: fallbackSession
    val orderedItems = remember(detail) {
        detail?.items?.let { latestAgentProgress(it).asReversed() }.orEmpty()
    }
    val duplicateAdoptedIds = remember(orderedItems) { duplicateAdoptedReportIds(orderedItems) }
    val activeStep = remember(detail, historyBefore, targetActivityId) {
        if (isLiveMode) {
            detail?.items?.let(::activeAgentStep)
        } else {
            null
        }
    }

    var nowMs by remember(activeStep?.id) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(activeStep?.id) {
        if (activeStep == null) return@LaunchedEffect
        nowMs = System.currentTimeMillis()
        while (true) {
            delay(1_000L)
            nowMs = System.currentTimeMillis()
        }
    }

    val listState = rememberLazyListState()
    val isDragged by listState.interactionSource.collectIsDraggedAsState()
    val isNearBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            val total = info.totalItemsCount
            if (total == 0) true
            else (info.visibleItemsInfo.lastOrNull()?.index ?: 0) >= total - 2
        }
    }
    LaunchedEffect(isDragged, isNearBottom) {
        if (isDragged && !isNearBottom) {
            followBottom = false
        } else if (isNearBottom && isLiveMode) {
            followBottom = true
        }
    }

    // Auto-scroll to latest item in live mode (newest is at bottom).
    LaunchedEffect(orderedItems.lastOrNull()?.id, orderedItems.size, followBottom, isLiveMode) {
        if (!isLiveMode || !followBottom || orderedItems.isEmpty()) return@LaunchedEffect
        withFrameNanos { }
        val total = listState.layoutInfo.totalItemsCount
        val targetIndex = (total - 1).coerceAtLeast(0)
        if (targetIndex > 0) {
            listState.scrollToItem(targetIndex)
        }
    }

    // Scroll to specific activity when opened via "定位来源".
    LaunchedEffect(targetActivityId, orderedItems) {
        val targetId = targetActivityId ?: return@LaunchedEffect
        if (scrolledToTarget == targetId) return@LaunchedEffect
        val idx = orderedItems.indexOfFirst { it.id == targetId }
        if (idx >= 0) {
            val headerOffset = (if (detail?.nextCursor != null) 1 else 0) +
                (if (!error.isNullOrBlank()) 1 else 0)
            listState.animateScrollToItem(idx + headerOffset)
            scrolledToTarget = targetId
        }
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 260.dp, max = maxHeight),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            IconButton(onClick = onBack, modifier = Modifier.size(34.dp)) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = "返回子 Agent 列表",
                    tint = colors.ink,
                    modifier = Modifier.size(18.dp),
                )
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = currentSession?.name?.ifBlank { "子 Agent" } ?: "子 Agent",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                currentSession?.goal?.takeIf { it.isNotBlank() }?.let { goal ->
                    Text(
                        text = goal,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.secondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (currentSession != null) {
                AgentStatusPill(status = currentSession.status)
            }
        }

        if (!isLiveMode) {
            PaSecondaryButton(
                text = "返回最新活动",
                onClick = onReturnLatest,
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f, fill = false),
        ) {
            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (!error.isNullOrBlank()) {
                    item(key = "thread-error") {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            PaBanner(text = error!!, tone = BannerTone.Error)
                            PaSecondaryButton(text = "重试", onClick = { retry++ })
                        }
                    }
                }

                if (detail == null && loading && error.isNullOrBlank()) {
                    item(key = "thread-loading") {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.padding(vertical = 12.dp),
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = colors.ink,
                            )
                            Text(
                                text = "正在加载子线程…",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        }
                    }
                }

                val nextCursor = detail?.nextCursor
                if (nextCursor != null) {
                    item(key = "thread-older") {
                        PaSecondaryButton(
                            text = "查看更早活动",
                            onClick = { onLoadOlder(nextCursor) },
                        )
                    }
                }

                if (detail != null && orderedItems.isEmpty()) {
                    item(key = "thread-empty") {
                        Text(
                            text = "暂无活动记录。",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.secondary,
                            modifier = Modifier.padding(vertical = 8.dp),
                        )
                    }
                }

                items(orderedItems, key = { it.id }) { item ->
                    val isActive = activeStep?.id == item.id
                    val isHighlighted = item.id == targetActivityId
                    AgentActivityRow(
                        item = item,
                        isActive = isActive,
                        isDuplicateAdoptedReport = item.id in duplicateAdoptedIds,
                        elapsedMs = if (isActive) {
                            parseAgentEpochMs(item.at)?.let { (nowMs - it).coerceAtLeast(0L) }
                        } else {
                            null
                        },
                        highlighted = isHighlighted,
                        onOpenArtifact = onOpenArtifact,
                        onOpenExternalUrl = onOpenExternalUrl,
                    )
                }

                item(key = "thread-bottom-spacer") {
                    Spacer(modifier = Modifier.height(16.dp))
                }
            }

            if (isLiveMode && !isNearBottom && orderedItems.size > 3) {
                Row(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 8.dp)
                        .clip(PaShapeTokens.pill)
                        .background(colors.accent)
                        .clickable {
                            followBottom = true
                            scope.launch {
                                val target = (listState.layoutInfo.totalItemsCount - 1).coerceAtLeast(0)
                                listState.animateScrollToItem(target)
                            }
                        }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.ArrowDownward,
                        contentDescription = null,
                        tint = colors.onAccent,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "查看最新",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Medium,
                        color = colors.onAccent,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AgentActivityRow(
    item: AgentActivity,
    isActive: Boolean,
    isDuplicateAdoptedReport: Boolean,
    elapsedMs: Long?,
    highlighted: Boolean,
    onOpenArtifact: (AgentArtifact) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
) {
    val colors = PaTheme.colors
    val cardBg = if (highlighted) colors.accentSoft else colors.rail
    val cardBorder = if (highlighted) colors.controlBorderStrong else colors.divider
    val dotColor = activityDotColor(item, isActive, colors)

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(cardBg)
            .border(1.dp, cardBorder, PaShapeTokens.control)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Box(
            modifier = Modifier
                .padding(top = 6.dp)
                .size(7.dp)
                .clip(CircleShape)
                .background(dotColor),
        )

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                FlowRow(
                    modifier = Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        text = agentActionLabel(item.kind),
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.ink,
                        modifier = Modifier.align(Alignment.CenterVertically),
                    )
                    item.tool?.takeIf { it.isNotBlank() }?.let { tool ->
                        MetaTag(text = tool, modifier = Modifier.align(Alignment.CenterVertically))
                    }
                    item.modelId?.takeIf { it.isNotBlank() }?.let { modelId ->
                        MetaTag(text = modelId, modifier = Modifier.align(Alignment.CenterVertically))
                    }
                    if (item.version > 1) {
                        MetaTag(text = "v${item.version}", modifier = Modifier.align(Alignment.CenterVertically))
                    }
                    val durationValue = item.durationMs ?: elapsedMs
                    if (durationValue != null) {
                        Text(
                            text = formatAgentDurationMs(durationValue),
                            style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                            color = colors.secondary,
                            modifier = Modifier.align(Alignment.CenterVertically),
                        )
                    }
                }
                if (item.at.isNotBlank()) {
                    Text(
                        text = formatAgentTime(item.at),
                        style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                        color = colors.secondary,
                        maxLines = 1,
                    )
                }
            }

            item.source?.takeIf { it.isNotBlank() }?.let { source ->
                Text(
                    text = source,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }

            item.goal?.takeIf { it.isNotBlank() }?.let { goal ->
                SelectionContainer {
                    Text(
                        text = goal,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.ink,
                    )
                }
            }

            item.summary?.takeIf { it.isNotBlank() }?.let { summary ->
                SelectionContainer {
                    Text(
                        text = summary,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
            }

            val report = item.report
            if (isDuplicateAdoptedReport) {
                Text(
                    text = "已采纳上方提交的报告",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.secondary,
                )
            } else if (report != null && report !is JsonNull) {
                CollapsibleReportBox(
                    activityId = item.id,
                    report = report,
                    onOpenExternalUrl = onOpenExternalUrl,
                )
            }

            val details = item.reportDetails
            if (details != null && !isDuplicateAdoptedReport) {
                val sources = details.sources.orEmpty().filter { it.title.isNotBlank() }
                if (sources.isNotEmpty()) {
                    Text(
                        text = "来源：${sources.joinToString("、") { it.title }}",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.secondary,
                    )
                }
                val issues = details.issues.orEmpty().filter { it.isNotBlank() }
                if (issues.isNotEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.xs)
                            .background(colors.dangerSurface)
                            .border(1.dp, colors.danger.copy(alpha = 0.25f), PaShapeTokens.xs)
                            .padding(8.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Text(
                            text = "验收问题",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.danger,
                        )
                        issues.forEach { issue ->
                            Text(
                                text = "• $issue",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.ink,
                            )
                        }
                    }
                }
                val unresolved = details.unresolved.orEmpty().filter { it.isNotBlank() }
                if (unresolved.isNotEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.xs)
                            .background(colors.warning.copy(alpha = 0.1f))
                            .border(1.dp, colors.warning.copy(alpha = 0.3f), PaShapeTokens.xs)
                            .padding(8.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Text(
                            text = "未解决项",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.warning,
                        )
                        unresolved.forEach { entry ->
                            Text(
                                text = "• $entry",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.ink,
                            )
                        }
                    }
                }
            }

            item.artifact?.let { artifact ->
                val presentation = filePresentation(artifact.name, artifact.format)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.control)
                        .background(colors.surface)
                        .border(1.dp, colors.divider, PaShapeTokens.control)
                        .clickable { onOpenArtifact(artifact) }
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FileTypeBadge(presentation = presentation)
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = artifact.name,
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Medium,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = presentation.label,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.secondary,
                        )
                    }
                    Icon(
                        imageVector = Icons.Outlined.Download,
                        contentDescription = "打开或下载 ${artifact.name}",
                        tint = colors.secondary,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }

            item.errorCode?.takeIf { it.isNotBlank() }?.let { code ->
                Text(
                    text = agentErrorMessage(code),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.danger,
                )
            }
        }
    }
}

@Composable
private fun MetaTag(
    text: String,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    Box(
        modifier = modifier
            .clip(PaShapeTokens.xs)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.xs)
            .padding(horizontal = 5.dp, vertical = 1.dp),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            color = colors.secondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun CollapsibleReportBox(
    activityId: String,
    report: JsonElement,
    onOpenExternalUrl: (String) -> Unit,
) {
    val colors = PaTheme.colors
    val isStringReport = report is JsonPrimitive && report.isString
    val rawText = remember(report) {
        if (isStringReport) (report as JsonPrimitive).content else formatAgentReportJson(report)
    }
    val isLong = remember(rawText) {
        rawText.length > 260 || rawText.count { it == '\n' } >= 6
    }
    var expanded by remember(activityId) { mutableStateOf(!isLong) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.control)
            .padding(9.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (!expanded) {
            Text(
                text = rawText.trim(),
                style = if (isStringReport) {
                    MaterialTheme.typography.bodySmall
                } else {
                    MaterialTheme.typography.bodySmall.copy(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 16.sp,
                    )
                },
                color = colors.ink,
                maxLines = 5,
                overflow = TextOverflow.Ellipsis,
            )
        } else if (isStringReport) {
            MarkdownContent(
                content = rawText,
                onOpenExternalUrl = onOpenExternalUrl,
            )
        } else {
            SelectionContainer {
                Text(
                    text = rawText,
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 16.sp,
                    ),
                    color = colors.ink,
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                )
            }
        }

        if (isLong) {
            Row(
                modifier = Modifier
                    .clip(PaShapeTokens.xs)
                    .clickable { expanded = !expanded }
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = if (expanded) "收起报告" else "展开完整报告",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Medium,
                    color = colors.accent,
                )
                Icon(
                    imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                    tint = colors.accent,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
    }
}
