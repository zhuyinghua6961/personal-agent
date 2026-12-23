package com.personalagent.feature.documents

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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.MyLocation
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Visibility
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaConfirmDialog
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AgentActivityPage
import com.personalagent.core.model.AgentArtifact
import com.personalagent.core.model.AgentFileSource
import com.personalagent.core.model.AgentListPage
import com.personalagent.core.model.AgentThreadTarget
import com.personalagent.core.model.ConversationFile
import com.personalagent.core.model.DocumentLocation
import com.personalagent.core.model.Message
import com.personalagent.core.model.resolveFileReaderFormat
import com.personalagent.core.network.DocumentRepository
import com.personalagent.core.ui.FileTypeBadge
import com.personalagent.core.ui.filePresentation
import com.personalagent.core.ui.fileSizeLabel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

enum class ConversationDetailsTab { FILES, QUESTIONS, AGENTS }

private val IMAGE_MIME_TYPES = setOf("image/png", "image/jpeg", "image/gif", "image/webp")

private fun documentStatusLabel(status: String): String = when (status) {
    "unparsed" -> "未解析"
    "queued" -> "等待解析"
    "parsing" -> "解析中"
    "ready" -> "可预览"
    "failed" -> "解析失败"
    else -> status
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationDetailsSheet(
    conversationId: String,
    messages: List<Message>,
    messageRevision: String,
    fileRevision: Int = 0,
    agentGlobalRevision: Int = 0,
    agentSessionRevisions: Map<String, Int> = emptyMap(),
    pendingAgentMcpCount: Int = 0,
    onOpenAgentMcpConfirmations: (() -> Unit)? = null,
    initialTab: ConversationDetailsTab = ConversationDetailsTab.FILES,
    initialTarget: DocumentLocation?,
    initialAgentTarget: AgentThreadTarget? = null,
    liveAgentPage: AgentListPage? = null,
    liveAgentLoading: Boolean = false,
    liveAgentError: String? = null,
    onRetryAgents: () -> Unit = {},
    onLoadAgentPage: suspend (before: String?) -> Result<AgentListPage> = { Result.failure(IllegalStateException("未配置子 Agent 接口")) },
    onLoadAgentDetail: suspend (sessionId: String, before: String?, at: String?) -> Result<AgentActivityPage> = { _, _, _ -> Result.failure(IllegalStateException("未配置子线程接口")) },
    onOpenAgentArtifact: (AgentArtifact) -> Unit = {},
    onOpenExternalUrl: (String) -> Unit = {},
    documentRepository: DocumentRepository,
    onLocateMessage: (String) -> Unit,
    onOpenInReader: (ConversationFile) -> Unit = {},
    onDownloadFile: (ConversationFile) -> Unit,
    onToast: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var activeTab by remember(conversationId, initialTarget, initialTab, initialAgentTarget) {
        mutableStateOf(
            when {
                initialAgentTarget != null -> ConversationDetailsTab.AGENTS
                initialTarget != null -> ConversationDetailsTab.FILES
                else -> initialTab
            },
        )
    }
    val agentsNavState = remember(conversationId) { AgentsTabNavState(initialAgentTarget) }
    LaunchedEffect(initialAgentTarget) {
        if (initialAgentTarget != null) {
            agentsNavState.openTarget(initialAgentTarget)
        }
    }
    var files by remember(conversationId) { mutableStateOf<List<ConversationFile>>(emptyList()) }
    var loading by remember(conversationId) { mutableStateOf(true) }
    var busy by remember(conversationId) { mutableStateOf(false) }
    var error by remember(conversationId) { mutableStateOf<String?>(null) }

    var previewFileId by remember(conversationId, initialTarget) {
        mutableStateOf(initialTarget?.attachmentId.orEmpty())
    }
    var targetedSource by remember(conversationId, initialTarget) {
        mutableStateOf(initialTarget?.sourceId?.takeIf { it.isNotBlank() })
    }
    var targetedCell by remember(conversationId, initialTarget) {
        mutableStateOf(initialTarget?.cell?.takeIf { it.isNotBlank() })
    }
    var deleteCandidate by remember { mutableStateOf<ConversationFile?>(null) }

    suspend fun loadFiles(manual: Boolean) {
        if (manual) {
            loading = true
            error = null
        }
        documentRepository.listFiles(conversationId)
            .onSuccess { loaded ->
                files = loaded
                if (manual) error = null
            }
            .onFailure { err ->
                if (manual) error = err.message ?: "无法加载文件列表，请重试。"
            }
        if (manual) loading = false
    }

    LaunchedEffect(conversationId) {
        loadFiles(manual = true)
    }

    LaunchedEffect(conversationId, messageRevision, fileRevision) {
        if (!loading) {
            loadFiles(manual = false)
        }
    }

    val hasParsingFiles = files.any { it.document?.status == "queued" || it.document?.status == "parsing" }
    LaunchedEffect(conversationId, activeTab, hasParsingFiles, busy, loading) {
        if (activeTab != ConversationDetailsTab.FILES || !hasParsingFiles || busy || loading) return@LaunchedEffect
        while (true) {
            delay(1_500L)
            loadFiles(manual = false)
        }
    }

    val uploads = remember(files) { files.filter { !it.generated && it.sourceKind != "email_attachment" } }
    val emailAttachments = remember(files) { files.filter { it.sourceKind == "email_attachment" } }
    val generated = remember(files) { files.filter { it.generated && it.sourceKind != "email_attachment" } }
    val questions = remember(messages) { messages.filter { it.role == "user" } }
    val activeAgentCount = liveAgentPage?.active?.size ?: 0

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
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "对话详情",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (activeTab == ConversationDetailsTab.FILES) {
                        IconButton(
                            onClick = { scope.launch { loadFiles(manual = true) } },
                            enabled = !loading && !busy,
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Refresh,
                                contentDescription = "刷新文件列表",
                                tint = colors.secondary,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    } else if (activeTab == ConversationDetailsTab.AGENTS) {
                        IconButton(
                            onClick = onRetryAgents,
                            enabled = !liveAgentLoading,
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Refresh,
                                contentDescription = "刷新子 Agent 列表",
                                tint = colors.secondary,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                    IconButton(onClick = onDismiss) {
                        Icon(
                            imageVector = Icons.Outlined.Close,
                            contentDescription = "关闭对话详情",
                            tint = colors.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.control)
                    .padding(3.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                TabChip(
                    label = "文件 (${files.size})",
                    selected = activeTab == ConversationDetailsTab.FILES,
                    onClick = { activeTab = ConversationDetailsTab.FILES },
                    modifier = Modifier.weight(1f),
                )
                TabChip(
                    label = "问题 (${questions.size})",
                    selected = activeTab == ConversationDetailsTab.QUESTIONS,
                    onClick = { activeTab = ConversationDetailsTab.QUESTIONS },
                    modifier = Modifier.weight(1f),
                )
                TabChip(
                    label = if (activeAgentCount > 0) "子 Agent ($activeAgentCount)" else "子 Agent",
                    selected = activeTab == ConversationDetailsTab.AGENTS,
                    onClick = {
                        if (activeTab == ConversationDetailsTab.AGENTS && agentsNavState.openedSessionId != null) {
                            agentsNavState.backToList()
                        }
                        activeTab = ConversationDetailsTab.AGENTS
                    },
                    modifier = Modifier.weight(1f),
                )
            }

            HorizontalDivider(color = colors.divider)

            val waitingAgentConfirmations = pendingAgentMcpCount > 0 ||
                liveAgentPage?.active?.any { it.status == "waiting_confirmation" } == true
            if (waitingAgentConfirmations && onOpenAgentMcpConfirmations != null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.panel)
                        .background(colors.accent.copy(alpha = 0.08f))
                        .border(1.dp, colors.accent.copy(alpha = 0.28f), PaShapeTokens.panel)
                        .clickable { onOpenAgentMcpConfirmations() }
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Cable,
                        contentDescription = null,
                        tint = colors.accent,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = if (pendingAgentMcpCount > 0) {
                            "有 $pendingAgentMcpCount 项待确认 MCP 调用"
                        } else {
                            "子 Agent 正在等待确认 MCP 调用"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Medium,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Box(
                        modifier = Modifier
                            .clip(PaShapeTokens.pill)
                            .background(colors.accent)
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Text(
                            text = "前往确认",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.onAccent,
                        )
                    }
                }
            }

            when (activeTab) {
                ConversationDetailsTab.FILES -> {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 240.dp, max = 520.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (!error.isNullOrBlank()) {
                        item(key = "files-error") {
                            PaBanner(text = error!!, tone = BannerTone.Error)
                        }
                    }

                    if (!targetedSource.isNullOrBlank() && !loading && error == null && files.none { it.id == previewFileId }) {
                        item(key = "missing-source") {
                            PaBanner(text = "来源附件已删除或无法访问。", tone = BannerTone.Error)
                        }
                    }

                    if (loading) {
                        item(key = "files-loading") {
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
                                    text = "正在加载文件…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.secondary,
                                )
                            }
                        }
                    } else {
                        item(key = "uploads-header") {
                            Text(
                                text = "上传的文件",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.secondary,
                            )
                        }
                        if (uploads.isEmpty()) {
                            item(key = "uploads-empty") {
                                EmptyHintRow(
                                    icon = Icons.Outlined.FolderOpen,
                                    text = "此对话暂无上传文件。",
                                )
                            }
                        } else {
                            itemsIndexed(uploads, key = { _, file -> "up-${file.id}" }) { _, file ->
                                FileItemBlock(
                                    conversationId = conversationId,
                                    file = file,
                                    expanded = previewFileId == file.id,
                                    targetedSource = if (previewFileId == file.id) targetedSource else null,
                                    targetedCell = if (previewFileId == file.id) targetedCell else null,
                                    busy = busy,
                                    documentRepository = documentRepository,
                                    onTogglePreview = {
                                        if (previewFileId == file.id) {
                                            previewFileId = ""
                                        } else {
                                            previewFileId = file.id
                                            targetedSource = null
                                            targetedCell = null
                                        }
                                    },
                                    onLocate = { msgId ->
                                        onDismiss()
                                        onLocateMessage(msgId)
                                    },
                                    onLocateAgent = { source ->
                                        val sid = source.sessionId?.takeIf { it.isNotBlank() } ?: return@FileItemBlock
                                        agentsNavState.openTarget(AgentThreadTarget(sessionId = sid, activityId = source.activityId))
                                        activeTab = ConversationDetailsTab.AGENTS
                                    },
                                    onOpenInReader = {
                                        onDismiss()
                                        onOpenInReader(file)
                                    },
                                    onDownload = { onDownloadFile(file) },
                                    onRequestDelete = { deleteCandidate = file },
                                    onParse = {
                                        scope.launch {
                                            busy = true
                                            error = null
                                            documentRepository.parseDocument(conversationId, file.id)
                                                .onSuccess { updated ->
                                                    files = files.map { item ->
                                                        if (item.id == file.id) item.copy(document = updated) else item
                                                    }
                                                }
                                                .onFailure { err -> error = err.message ?: "文档解析失败，请重试。" }
                                            busy = false
                                        }
                                    },
                                    onToast = onToast,
                                )
                            }
                        }

                        if (emailAttachments.isNotEmpty()) {
                            item(key = "email-attachments-header") {
                                Spacer(modifier = Modifier.height(6.dp))
                                Text(
                                    text = "邮件附件",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = colors.secondary,
                                )
                            }
                            itemsIndexed(emailAttachments, key = { _, file -> "mail-${file.id}" }) { _, file ->
                                FileItemBlock(
                                    conversationId = conversationId,
                                    file = file,
                                    expanded = previewFileId == file.id,
                                    targetedSource = if (previewFileId == file.id) targetedSource else null,
                                    targetedCell = if (previewFileId == file.id) targetedCell else null,
                                    busy = busy,
                                    documentRepository = documentRepository,
                                    onTogglePreview = {
                                        if (previewFileId == file.id) {
                                            previewFileId = ""
                                        } else {
                                            previewFileId = file.id
                                            targetedSource = null
                                            targetedCell = null
                                        }
                                    },
                                    onLocate = { msgId ->
                                        onDismiss()
                                        onLocateMessage(msgId)
                                    },
                                    onLocateAgent = { source ->
                                        val sid = source.sessionId?.takeIf { it.isNotBlank() } ?: return@FileItemBlock
                                        agentsNavState.openTarget(AgentThreadTarget(sessionId = sid, activityId = source.activityId))
                                        activeTab = ConversationDetailsTab.AGENTS
                                    },
                                    onOpenInReader = {
                                        onDismiss()
                                        onOpenInReader(file)
                                    },
                                    onDownload = { onDownloadFile(file) },
                                    onRequestDelete = { deleteCandidate = file },
                                    onParse = {
                                        scope.launch {
                                            busy = true
                                            error = null
                                            documentRepository.parseDocument(conversationId, file.id)
                                                .onSuccess { updated ->
                                                    files = files.map { item ->
                                                        if (item.id == file.id) item.copy(document = updated) else item
                                                    }
                                                }
                                                .onFailure { err -> error = err.message ?: "文档解析失败，请重试。" }
                                            busy = false
                                        }
                                    },
                                    onToast = onToast,
                                )
                            }
                        }

                        item(key = "generated-header") {
                            Spacer(modifier = Modifier.height(6.dp))
                            Text(
                                text = "生成的文件",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.secondary,
                            )
                        }
                        if (generated.isEmpty()) {
                            item(key = "generated-empty") {
                                EmptyHintRow(
                                    icon = Icons.Outlined.Description,
                                    text = "此对话暂无生成文件。",
                                )
                            }
                        } else {
                            itemsIndexed(generated, key = { _, file -> "gen-${file.id}" }) { _, file ->
                                FileItemBlock(
                                    conversationId = conversationId,
                                    file = file,
                                    expanded = previewFileId == file.id,
                                    targetedSource = if (previewFileId == file.id) targetedSource else null,
                                    targetedCell = if (previewFileId == file.id) targetedCell else null,
                                    busy = busy,
                                    documentRepository = documentRepository,
                                    onTogglePreview = {
                                        if (previewFileId == file.id) {
                                            previewFileId = ""
                                        } else {
                                            previewFileId = file.id
                                            targetedSource = null
                                            targetedCell = null
                                        }
                                    },
                                    onLocate = { msgId ->
                                        onDismiss()
                                        onLocateMessage(msgId)
                                    },
                                    onLocateAgent = { source ->
                                        val sid = source.sessionId?.takeIf { it.isNotBlank() } ?: return@FileItemBlock
                                        agentsNavState.openTarget(AgentThreadTarget(sessionId = sid, activityId = source.activityId))
                                        activeTab = ConversationDetailsTab.AGENTS
                                    },
                                    onOpenInReader = {
                                        onDismiss()
                                        onOpenInReader(file)
                                    },
                                    onDownload = { onDownloadFile(file) },
                                    onRequestDelete = { deleteCandidate = file },
                                    onParse = {
                                        scope.launch {
                                            busy = true
                                            error = null
                                            documentRepository.parseDocument(conversationId, file.id)
                                                .onSuccess { updated ->
                                                    files = files.map { item ->
                                                        if (item.id == file.id) item.copy(document = updated) else item
                                                    }
                                                }
                                                .onFailure { err -> error = err.message ?: "文档解析失败，请重试。" }
                                            busy = false
                                        }
                                    },
                                    onToast = onToast,
                                )
                            }
                        }
                        item(key = "files-bottom-spacer") { Spacer(modifier = Modifier.height(12.dp)) }
                    }
                }
                }
                ConversationDetailsTab.QUESTIONS -> {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 240.dp, max = 520.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (questions.isEmpty()) {
                        item(key = "questions-empty") {
                            EmptyHintRow(
                                icon = Icons.Outlined.Description,
                                text = "此对话暂无问题。",
                            )
                        }
                    } else {
                        itemsIndexed(questions, key = { _, msg -> "q-${msg.id}" }) { idx, msg ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(PaShapeTokens.panel)
                                    .background(colors.rail)
                                    .border(1.dp, colors.divider, PaShapeTokens.panel)
                                    .clickable {
                                        onDismiss()
                                        onLocateMessage(msg.id)
                                    }
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                verticalAlignment = Alignment.Top,
                            ) {
                                Text(
                                    text = "${idx + 1}.",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = colors.secondary,
                                )
                                Text(
                                    text = msg.content.ifBlank { "（附件消息）" },
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = colors.ink,
                                    maxLines = 3,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                        item(key = "questions-bottom-spacer") { Spacer(modifier = Modifier.height(12.dp)) }
                    }
                }
                }
                ConversationDetailsTab.AGENTS -> {
                    ConversationAgentsTab(
                        conversationId = conversationId,
                        agentGlobalRevision = agentGlobalRevision,
                        agentSessionRevisions = agentSessionRevisions,
                        livePage = liveAgentPage,
                        liveLoading = liveAgentLoading,
                        liveError = liveAgentError,
                        navState = agentsNavState,
                        onRetryLive = onRetryAgents,
                        onLoadAgentPage = onLoadAgentPage,
                        onLoadAgentDetail = onLoadAgentDetail,
                        onOpenArtifact = onOpenAgentArtifact,
                        onOpenExternalUrl = onOpenExternalUrl,
                    )
                }
            }
        }
    }

    deleteCandidate?.let { target ->
        PaConfirmDialog(
            title = "删除文件",
            message = "确定要删除「${target.name}」吗？删除后将无法继续预览或引用该文件。",
            confirmLabel = "删除",
            danger = true,
            busy = busy,
            onConfirm = {
                scope.launch {
                    busy = true
                    error = null
                    documentRepository.deleteFile(conversationId, target.id)
                        .onSuccess {
                            files = files.filterNot { it.id == target.id }
                            if (previewFileId == target.id) {
                                previewFileId = ""
                                targetedSource = null
                                targetedCell = null
                            }
                            onToast("文件已删除")
                        }
                        .onFailure { err -> error = err.message ?: "文件删除失败，请重试。" }
                    busy = false
                    deleteCandidate = null
                }
            },
            onDismiss = { deleteCandidate = null },
        )
    }
}

@Composable
private fun FileItemBlock(
    conversationId: String,
    file: ConversationFile,
    expanded: Boolean,
    targetedSource: String?,
    targetedCell: String?,
    busy: Boolean,
    documentRepository: DocumentRepository,
    onTogglePreview: () -> Unit,
    onLocate: (String) -> Unit,
    onLocateAgent: (AgentFileSource) -> Unit,
    onOpenInReader: () -> Unit,
    onDownload: () -> Unit,
    onRequestDelete: () -> Unit,
    onParse: () -> Unit,
    onToast: (String) -> Unit,
) {
    val colors = PaTheme.colors
    val doc = file.document
    val isImage = doc == null && file.contentType in IMAGE_MIME_TYPES
    val canPreview = doc?.status == "ready" || isImage
    var imageFailed by remember(file.id, expanded) { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FileTypeBadge(presentation = filePresentation(file.name, doc?.kind))
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = file.name,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (file.sourceKind == "email_attachment") {
                        Box(
                            modifier = Modifier
                                .clip(PaShapeTokens.pill)
                                .background(colors.accent.copy(alpha = 0.12f))
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        ) {
                            Text(
                                text = "邮件附件",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.accent,
                            )
                        }
                    }
                }
                val subtitle = buildString {
                    append(fileSizeLabel(file.size))
                    if (doc != null) {
                        append(" · ")
                        append(documentStatusLabel(doc.status))
                    }
                    if (file.sourceKind == "email_attachment") {
                        val subject = file.sourceMeta?.emailSubject?.trim().orEmpty()
                        val from = file.sourceMeta?.emailFrom?.trim().orEmpty()
                        if (subject.isNotEmpty()) {
                            append(" · ")
                            append(subject)
                        } else if (from.isNotEmpty()) {
                            append(" · ")
                            append(from)
                        }
                    }
                }
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = colors.secondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val agentSource = file.agentSource
            val fallbackMessageId = file.messageId?.takeIf { it.isNotBlank() }
                ?: agentSource?.messageId?.takeIf { it.isNotBlank() }
            if (agentSource != null && !agentSource.sessionId.isNullOrBlank()) {
                SmallActionChip(
                    icon = Icons.Outlined.MyLocation,
                    label = "定位来源",
                    onClick = { onLocateAgent(agentSource) },
                )
            } else if (fallbackMessageId != null) {
                SmallActionChip(
                    icon = Icons.Outlined.MyLocation,
                    label = "定位",
                    onClick = { onLocate(fallbackMessageId) },
                )
            }
            if (resolveFileReaderFormat(file.name) != null) {
                SmallActionChip(
                    icon = Icons.Outlined.Visibility,
                    label = "阅读",
                    onClick = onOpenInReader,
                )
            }
            if (canPreview) {
                SmallActionChip(
                    icon = if (doc != null) Icons.Outlined.Description else Icons.Outlined.Image,
                    label = if (expanded) "收起预览" else "预览",
                    onClick = onTogglePreview,
                )
            }
            SmallActionChip(
                icon = Icons.Outlined.Download,
                label = "下载",
                onClick = onDownload,
            )
            SmallActionChip(
                icon = Icons.Outlined.DeleteOutline,
                label = "删除",
                danger = true,
                enabled = !busy,
                onClick = onRequestDelete,
            )
        }

        if (doc != null && (doc.status == "failed" || doc.status == "unparsed")) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (doc.status == "failed" && !doc.errorMessage.isNullOrBlank()) {
                    Text(
                        text = doc.errorMessage!!,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.danger,
                    )
                }
                PaSecondaryButton(
                    text = if (doc.status == "failed") "重试解析" else "解析文档",
                    onClick = onParse,
                    enabled = !busy,
                )
            }
        }

        if (expanded && doc?.status == "ready") {
            DocumentPreviewPanel(
                conversationId = conversationId,
                fileId = file.id,
                fileName = file.name,
                document = doc,
                targetedSource = targetedSource,
                targetedCell = targetedCell,
                documentRepository = documentRepository,
                onToast = onToast,
            )
        }

        if (expanded && isImage) {
            if (imageFailed) {
                Text(
                    text = "无法预览此图片。",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.danger,
                )
            } else {
                AsyncImage(
                    model = documentRepository.inlineImageUrl(conversationId, file.id),
                    contentDescription = file.name,
                    contentScale = ContentScale.Fit,
                    onError = { imageFailed = true },
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 120.dp, max = 280.dp)
                        .clip(PaShapeTokens.control)
                        .background(colors.surface)
                        .border(1.dp, colors.divider, PaShapeTokens.control),
                )
            }
        }
    }
}

@Composable
private fun SmallActionChip(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    danger: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    val fg = when {
        !enabled -> colors.secondary.copy(alpha = 0.45f)
        danger -> colors.danger
        else -> colors.ink
    }
    Row(
        modifier = Modifier
            .clip(PaShapeTokens.xs)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.xs)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(imageVector = icon, contentDescription = null, tint = fg, modifier = Modifier.size(14.dp))
        Text(text = label, style = MaterialTheme.typography.labelMedium, color = fg)
    }
}

@Composable
private fun TabChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    Box(
        modifier = modifier
            .clip(PaShapeTokens.xs)
            .background(if (selected) colors.surface else colors.rail)
            .clickable(onClick = onClick)
            .padding(vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) colors.ink else colors.secondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun EmptyHintRow(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    text: String,
) {
    val colors = PaTheme.colors
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        modifier = Modifier.padding(vertical = 6.dp),
    ) {
        Icon(imageVector = icon, contentDescription = null, tint = colors.secondary, modifier = Modifier.size(16.dp))
        Text(text = text, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
    }
}
