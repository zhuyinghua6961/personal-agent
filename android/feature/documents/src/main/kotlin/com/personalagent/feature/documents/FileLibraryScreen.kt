package com.personalagent.feature.documents

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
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
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil3.compose.AsyncImage
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaConfirmDialog
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AgentFileSource
import com.personalagent.core.model.FileReaderTarget
import com.personalagent.core.model.LibraryFileItem
import com.personalagent.core.model.resolveFileReaderFormat
import com.personalagent.core.network.DocumentRepository
import com.personalagent.core.ui.FileTypeBadge
import com.personalagent.core.ui.filePresentation
import com.personalagent.core.ui.fileSizeLabel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val LIBRARY_IMAGE_MIMES = setOf("image/png", "image/jpeg", "image/gif", "image/webp")
private val LIBRARY_TIME_FORMATTER = DateTimeFormatter.ofPattern("MM-dd HH:mm")

private val SOURCE_FILTERS = listOf(
    "all" to "全部文件",
    "generated" to "生成的文件",
    "uploaded" to "上传的文件",
    "email_attachment" to "邮件附件",
)

private val KIND_FILTERS = listOf(
    "all" to "全部类型",
    "pdf" to "PDF",
    "word" to "Word",
    "excel" to "Excel",
    "image" to "图片",
    "markdown" to "Markdown",
    "other" to "其他",
)

private fun formatLibraryTime(iso: String): String = runCatching {
    val instant = Instant.parse(iso)
    instant.atZone(ZoneId.systemDefault()).format(LIBRARY_TIME_FORMATTER)
}.getOrDefault("")

@Composable
fun FileLibraryScreen(
    documentRepository: DocumentRepository,
    onOpenReader: (FileReaderTarget) -> Unit,
    onDownloadFile: (LibraryFileItem) -> Unit,
    onOpenConversation: (String, String?, AgentFileSource?) -> Unit,
    onToast: (String) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()

    var sourceFilter by remember { mutableStateOf("all") }
    var kindFilter by remember { mutableStateOf("all") }
    var queryInput by remember { mutableStateOf("") }
    var debouncedQuery by remember { mutableStateOf("") }
    var reloadNonce by remember { mutableIntStateOf(0) }

    var files by remember { mutableStateOf<List<LibraryFileItem>>(emptyList()) }
    var nextCursor by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    var loadingMore by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var deleteCandidate by remember { mutableStateOf<LibraryFileItem?>(null) }
    var deletingId by remember { mutableStateOf<String?>(null) }
    var previewImage by remember { mutableStateOf<LibraryFileItem?>(null) }

    LaunchedEffect(queryInput) {
        delay(240)
        debouncedQuery = queryInput.trim()
    }

    LaunchedEffect(sourceFilter, kindFilter, debouncedQuery, reloadNonce) {
        loading = true
        error = null
        documentRepository.listAccountFiles(
            source = sourceFilter,
            kind = kindFilter,
            query = debouncedQuery,
        ).onSuccess { response ->
            files = response.files
            nextCursor = response.nextCursor
            loading = false
        }.onFailure { err ->
            error = err.message ?: "无法加载文件库，请重试。"
            loading = false
        }
    }

    fun loadMore() {
        val cursor = nextCursor ?: return
        if (loadingMore) return
        scope.launch {
            loadingMore = true
            error = null
            documentRepository.listAccountFiles(
                source = sourceFilter,
                kind = kindFilter,
                query = debouncedQuery,
                cursor = cursor,
            ).onSuccess { response ->
                val seen = files.mapTo(HashSet(files.size)) { it.id }
                files = files + response.files.filter { it.id !in seen }
                nextCursor = response.nextCursor
            }.onFailure { err ->
                error = err.message ?: "加载更多文件失败，请重试。"
            }
            loadingMore = false
        }
    }

    fun openFileItem(item: LibraryFileItem) {
        val readerFmt = resolveFileReaderFormat(item.name)
        when {
            readerFmt != null -> onOpenReader(
                FileReaderTarget(
                    conversationId = item.conversationId,
                    fileId = item.id,
                    fileName = item.name,
                    size = item.size,
                    contentType = item.contentType,
                ),
            )
            item.contentType.lowercase() in LIBRARY_IMAGE_MIMES -> previewImage = item
            else -> onDownloadFile(item)
        }
    }

    Column(modifier = modifier.fillMaxSize().background(colors.canvas)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = "返回对话",
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = "文件库",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            IconButton(
                onClick = { reloadNonce++ },
                enabled = !loading && !loadingMore,
            ) {
                Icon(
                    imageVector = Icons.Outlined.Refresh,
                    contentDescription = "刷新文件库",
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
            }
        }
        HorizontalDivider(color = colors.divider)

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.surface)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PaTextField(
                label = "",
                value = queryInput,
                onValueChange = { queryInput = it },
                placeholder = "按文件名搜索…",
                trailingIcon = {
                    if (queryInput.isNotEmpty()) {
                        IconButton(onClick = { queryInput = "" }) {
                            Icon(
                                imageVector = Icons.Outlined.Close,
                                contentDescription = "清空搜索",
                                tint = colors.secondary,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    } else {
                        Icon(
                            imageVector = Icons.Outlined.Search,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                },
            )

            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(SOURCE_FILTERS, key = { it.first }) { (key, label) ->
                    FilterPill(
                        label = label,
                        selected = sourceFilter == key,
                        onClick = { sourceFilter = key },
                    )
                }
            }

            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(KIND_FILTERS, key = { it.first }) { (key, label) ->
                    FilterPill(
                        label = label,
                        selected = kindFilter == key,
                        onClick = { kindFilter = key },
                    )
                }
            }
        }
        HorizontalDivider(color = colors.divider)

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (error != null) {
                item(key = "files-err") {
                    PaBanner(text = error!!, tone = BannerTone.Error)
                }
            }

            if (loading && files.isEmpty()) {
                item(key = "files-loading") {
                    Row(
                        modifier = Modifier.padding(vertical = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(
                            color = colors.ink,
                            strokeWidth = 2.dp,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = "正在加载文件库…",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.secondary,
                        )
                    }
                }
            } else if (!loading && files.isEmpty()) {
                item(key = "files-empty") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.surface)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(horizontal = 20.dp, vertical = 32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.FolderOpen,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(32.dp),
                        )
                        Text(
                            text = if (debouncedQuery.isNotEmpty() || sourceFilter != "all" || kindFilter != "all") {
                                "没有符合筛选条件的文件"
                            } else {
                                "暂无文件，对话中生成与上传的文件都会集中在这里"
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.secondary,
                        )
                    }
                }
            }

            items(files, key = { it.id }) { item ->
                val presentation = filePresentation(item.name, item.document?.kind)
                val canPreview = resolveFileReaderFormat(item.name) != null ||
                    item.contentType.lowercase() in LIBRARY_IMAGE_MIMES
                val timeLabel = formatLibraryTime(item.createdAt)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.panel)
                        .background(colors.surface)
                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                        .clickable { openFileItem(item) }
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        FileTypeBadge(presentation = presentation)
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = item.name,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Medium,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val meta = buildString {
                                val sourceLabel = when {
                                    item.sourceKind == "email_attachment" -> "邮件附件"
                                    item.generated -> "生成"
                                    else -> "上传"
                                }
                                append(sourceLabel)
                                item.sourceMeta?.emailSubject?.takeIf { it.isNotBlank() }?.let { subject ->
                                    append(" · ")
                                    append(subject)
                                }
                                append(" · ")
                                append(fileSizeLabel(item.size))
                                if (timeLabel.isNotEmpty()) {
                                    append(" · ")
                                    append(timeLabel)
                                }
                            }
                            Text(
                                text = meta,
                                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                color = colors.secondary,
                                maxLines = 1,
                            )
                        }
                        if (canPreview) {
                            IconButton(onClick = { openFileItem(item) }) {
                                Icon(
                                    imageVector = Icons.Outlined.Visibility,
                                    contentDescription = "预览 ${item.name}",
                                    tint = colors.secondary,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                        IconButton(onClick = { onDownloadFile(item) }) {
                            Icon(
                                imageVector = Icons.Outlined.Download,
                                contentDescription = "下载 ${item.name}",
                                tint = colors.secondary,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                        IconButton(
                            onClick = { deleteCandidate = item },
                            enabled = deletingId != item.id,
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.DeleteOutline,
                                contentDescription = "删除 ${item.name}",
                                tint = colors.danger,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }

                    Row(
                        modifier = Modifier
                            .clip(PaShapeTokens.control)
                            .background(colors.rail)
                            .clickable {
                                onOpenConversation(
                                    item.conversationId,
                                    item.messageId ?: item.agentSource?.messageId,
                                    item.agentSource,
                                )
                            }
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.ChatBubbleOutline,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(13.dp),
                        )
                        Text(
                            text = item.conversationTitle.ifBlank { "未命名对话" },
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.secondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            if (nextCursor != null) {
                item(key = "files-more") {
                    Box(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        PaSecondaryButton(
                            text = if (loadingMore) "正在加载更多…" else "加载更多",
                            onClick = ::loadMore,
                            enabled = !loadingMore,
                        )
                    }
                }
            }
        }
    }

    val imageToPreview = previewImage
    if (imageToPreview != null) {
        Dialog(
            onDismissRequest = { previewImage = null },
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            Surface(modifier = Modifier.fillMaxSize(), color = colors.canvas) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .statusBarsPadding()
                        .navigationBarsPadding(),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(colors.surface)
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        IconButton(onClick = { previewImage = null }) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                                contentDescription = "关闭预览",
                                tint = colors.ink,
                            )
                        }
                        Text(
                            text = imageToPreview.name,
                            style = MaterialTheme.typography.titleSmall,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        IconButton(onClick = { onDownloadFile(imageToPreview) }) {
                            Icon(
                                imageVector = Icons.Outlined.Download,
                                contentDescription = "下载图片",
                                tint = colors.ink,
                            )
                        }
                    }
                    HorizontalDivider(color = colors.divider)
                    Box(
                        modifier = Modifier.weight(1f).fillMaxWidth().padding(16.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        AsyncImage(
                            model = documentRepository.inlineImageUrl(imageToPreview.conversationId, imageToPreview.id),
                            contentDescription = imageToPreview.name,
                            contentScale = ContentScale.Fit,
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                }
            }
        }
    }

    val pendingDelete = deleteCandidate
    if (pendingDelete != null) {
        PaConfirmDialog(
            title = "删除文件",
            message = "确定删除「${pendingDelete.name}」吗？删除后将无法在原对话和文件库中继续访问。",
            confirmLabel = "删除",
            danger = true,
            onDismiss = { deleteCandidate = null },
            onConfirm = {
                deleteCandidate = null
                deletingId = pendingDelete.id
                scope.launch {
                    documentRepository.deleteFile(pendingDelete.conversationId, pendingDelete.id)
                        .onSuccess {
                            files = files.filterNot { it.id == pendingDelete.id }
                            onToast("文件已删除")
                        }
                        .onFailure { err ->
                            onToast(err.message ?: "删除文件失败，请重试。")
                        }
                    deletingId = null
                }
            },
        )
    }
}

@Composable
private fun FilterPill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Text(
        text = label,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        color = if (selected) colors.onAccent else colors.secondary,
        modifier = Modifier
            .clip(PaShapeTokens.pill)
            .background(if (selected) colors.accent else colors.rail)
            .border(1.dp, if (selected) colors.accent else colors.controlBorder, PaShapeTokens.pill)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
    )
}
