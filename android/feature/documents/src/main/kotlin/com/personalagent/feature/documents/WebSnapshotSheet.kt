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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.WebSnapshot
import com.personalagent.core.model.WebSource
import com.personalagent.core.network.DocumentRepository
import com.personalagent.core.ui.MarkdownContent
import com.personalagent.core.ui.MarkdownLinks
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val SNAPSHOT_TIME_FMT: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm").withZone(ZoneId.systemDefault())

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WebSnapshotSheet(
    conversationId: String,
    turnId: String,
    source: WebSource,
    documentRepository: DocumentRepository,
    onOpenExternalUrl: (String) -> Unit,
    onToast: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scrollState = rememberScrollState()

    var snapshot by remember(conversationId, turnId, source.snapshotId) { mutableStateOf<WebSnapshot?>(null) }
    var error by remember(conversationId, turnId, source.snapshotId) { mutableStateOf<String?>(null) }
    var attempt by remember { mutableIntStateOf(0) }
    var showExcerpts by remember(conversationId, turnId, source.snapshotId) { mutableStateOf(false) }

    LaunchedEffect(conversationId, turnId, source.snapshotId, attempt) {
        val snapId = source.snapshotId
        if (snapId.isNullOrBlank()) {
            error = "该来源没有保存网页快照。"
            return@LaunchedEffect
        }
        snapshot = null
        error = null
        documentRepository.getWebSnapshot(conversationId, snapId, turnId)
            .onSuccess { snapshot = it }
            .onFailure { error = it.message ?: "无法加载这份网页资料。" }
    }

    LaunchedEffect(showExcerpts) {
        scrollState.scrollTo(0)
    }

    val url = snapshot?.url?.takeIf { it.isNotBlank() } ?: source.url
    val title = snapshot?.title?.takeIf { it.isNotBlank() } ?: source.title.ifBlank { url }
    val kind = snapshot?.kind ?: source.kind
    val fetchedAt = snapshot?.fetchedAt ?: source.fetchedAt
    val clipped = snapshot?.clipped ?: source.clipped
    val safeUrl = MarkdownLinks.safeExternalUrl(url)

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
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleMedium,
                        color = colors.ink,
                    )
                    val meta = buildString {
                        append(if (kind == "search_summary") "搜索摘要" else "页面正文")
                        if (!fetchedAt.isNullOrBlank()) {
                            formatIsoTime(fetchedAt)?.let { append(" · 获取于 $it") }
                        }
                        if (clipped == true) append(" · 抓取时已截断")
                    }
                    Text(
                        text = meta,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                    if (safeUrl.isNotEmpty()) {
                        Row(
                            modifier = Modifier
                                .clip(PaShapeTokens.xs)
                                .clickable { onOpenExternalUrl(safeUrl) }
                                .padding(vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = "打开原网页",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Medium,
                                color = colors.ink,
                            )
                            Icon(
                                imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                                contentDescription = null,
                                tint = colors.ink,
                                modifier = Modifier.size(14.dp),
                            )
                        }
                    }
                }
                IconButton(onClick = onDismiss) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭网页资料",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            if (snapshot?.submittedExcerpts != null) {
                Row(
                    modifier = Modifier
                        .clip(PaShapeTokens.control)
                        .background(colors.rail)
                        .border(1.dp, colors.divider, PaShapeTokens.control)
                        .padding(3.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    ViewSegmentButton(
                        label = "已保存资料",
                        selected = !showExcerpts,
                        onClick = { showExcerpts = false },
                        modifier = Modifier.weight(1f),
                    )
                    ViewSegmentButton(
                        label = "回答采用的段落",
                        selected = showExcerpts,
                        onClick = { showExcerpts = true },
                        modifier = Modifier.weight(1f),
                    )
                }
            }

            if (snapshot?.submittedInFull == true) {
                Text(
                    text = "本轮回答采用了整份快照",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }

            HorizontalDivider(color = colors.divider)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 180.dp, max = 480.dp)
                    .verticalScroll(scrollState)
                    .padding(bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                when {
                    error != null -> {
                        Text(
                            text = error!!,
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.danger,
                        )
                        PaSecondaryButton(
                            text = "重新加载",
                            onClick = { attempt++ },
                        )
                    }
                    snapshot == null -> {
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
                                text = "正在加载网页资料…",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        }
                    }
                    showExcerpts -> {
                        val passages = snapshot?.submittedExcerpts.orEmpty()
                        if (passages.isEmpty()) {
                            Text(
                                text = "暂无采用段落。",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        } else {
                            passages.forEach { passage ->
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(PaShapeTokens.panel)
                                        .background(colors.rail)
                                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                                        .padding(12.dp),
                                ) {
                                    MarkdownContent(
                                        content = passage,
                                        onOpenExternalUrl = onOpenExternalUrl,
                                        onCodeCopied = onToast,
                                    )
                                }
                            }
                        }
                    }
                    else -> {
                        MarkdownContent(
                            content = snapshot!!.text,
                            onOpenExternalUrl = onOpenExternalUrl,
                            onCodeCopied = onToast,
                        )
                    }
                }
            }
            Spacer(modifier = Modifier.height(4.dp))
        }
    }
}

@Composable
private fun ViewSegmentButton(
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
            .padding(vertical = 7.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) colors.ink else colors.secondary,
        )
    }
}

private fun formatIsoTime(iso: String): String? = runCatching {
    SNAPSHOT_TIME_FMT.format(Instant.parse(iso))
}.recoverCatching {
    SNAPSHOT_TIME_FMT.format(OffsetDateTime.parse(iso).toInstant())
}.getOrNull()
