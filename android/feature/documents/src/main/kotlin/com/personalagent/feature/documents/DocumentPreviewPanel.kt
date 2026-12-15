package com.personalagent.feature.documents

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AttachmentDocument
import com.personalagent.core.model.DocumentCell
import com.personalagent.core.model.DocumentSegment
import com.personalagent.core.model.DocumentSegmentListResponse
import com.personalagent.core.network.DocumentRepository

private val CELL_TYPE_LABELS = mapOf(
    "text" to "文本",
    "number" to "数值",
    "date" to "日期",
    "boolean" to "布尔值",
    "error" to "错误",
)

@Composable
fun DocumentPreviewPanel(
    conversationId: String,
    fileId: String,
    fileName: String,
    document: AttachmentDocument,
    targetedSource: String?,
    targetedCell: String?,
    documentRepository: DocumentRepository,
    onToast: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val clipboard = LocalClipboardManager.current

    val pages = document.pageCount?.takeIf { it > 0 }
    val last = (pages ?: document.segmentCount ?: 1).coerceAtLeast(1)
    val tableDocument = document.kind == "xlsx" || document.kind == "csv"
    val unit = when {
        pages != null -> "页"
        tableDocument -> "条"
        else -> "段"
    }

    var position by remember(fileId, targetedSource) { mutableIntStateOf(1) }
    var requestedInput by remember(fileId, targetedSource) { mutableStateOf("1") }
    var activeSource by remember(fileId, targetedSource) { mutableStateOf(targetedSource?.takeIf { it.isNotBlank() }) }
    var after by remember(fileId, targetedSource) { mutableIntStateOf(0) }
    var result by remember(fileId, targetedSource) { mutableStateOf<DocumentSegmentListResponse?>(null) }
    var error by remember(fileId, targetedSource) { mutableStateOf<String?>(null) }
    var attempt by remember(fileId, targetedSource) { mutableIntStateOf(0) }
    var showSlideImage by remember(fileId, targetedSource) { mutableStateOf(false) }
    var slideFailed by remember(fileId, targetedSource) { mutableStateOf(false) }

    val requestPosition = if (activeSource != null) 0 else position

    LaunchedEffect(conversationId, fileId, pages, activeSource, requestPosition, after, attempt) {
        result = null
        error = null
        val sourceId = activeSource
        if (sourceId != null) {
            documentRepository.getSegment(conversationId, fileId, sourceId)
                .onSuccess { seg ->
                    val located = (seg.page ?: seg.ordinal).coerceIn(1, last)
                    position = located
                    requestedInput = located.toString()
                    result = DocumentSegmentListResponse(segments = listOf(seg), nextAfter = null)
                }
                .onFailure { err ->
                    error = err.message ?: "无法加载文档位置。"
                }
        } else {
            val loaded = if (pages != null) {
                documentRepository.listSegments(
                    conversationId = conversationId,
                    fileId = fileId,
                    page = requestPosition,
                    after = after,
                    limit = 10,
                )
            } else {
                documentRepository.listSegments(
                    conversationId = conversationId,
                    fileId = fileId,
                    after = (requestPosition - 1).coerceAtLeast(0),
                    limit = 1,
                )
            }
            loaded
                .onSuccess { result = it }
                .onFailure { err -> error = err.message ?: "无法加载文档位置。" }
        }
    }

    fun go(next: Int) {
        val clamped = next.coerceIn(1, last)
        position = clamped
        requestedInput = clamped.toString()
        after = 0
        showSlideImage = false
        slideFailed = false
        activeSource = null
    }

    fun copySourceLink(sourceId: String, cell: String? = null) {
        val url = documentRepository.sourceShareUrl(conversationId, fileId, sourceId, cell)
        clipboard.setText(AnnotatedString(url))
        onToast("来源链接已复制。")
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.panel)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            IconButton(
                onClick = { go(position - 1) },
                enabled = position > 1,
                modifier = Modifier.size(32.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.ChevronLeft,
                    contentDescription = "上一$unit",
                    tint = if (position > 1) colors.ink else colors.secondary.copy(alpha = 0.4f),
                    modifier = Modifier.size(18.dp),
                )
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier.weight(1f),
            ) {
                Text(text = "第", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                Box(
                    modifier = Modifier
                        .widthIn(min = 44.dp, max = 68.dp)
                        .clip(PaShapeTokens.xs)
                        .background(colors.rail)
                        .border(1.dp, colors.controlBorder, PaShapeTokens.xs)
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    BasicTextField(
                        value = requestedInput,
                        onValueChange = { next ->
                            if (next.all { it.isDigit() } && next.length <= 6) {
                                requestedInput = next
                            }
                        },
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodySmall.copy(
                            color = colors.ink,
                            fontFeatureSettings = "tnum",
                        ),
                        cursorBrush = SolidColor(colors.ink),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Number,
                            imeAction = ImeAction.Go,
                        ),
                        keyboardActions = KeyboardActions(
                            onGo = {
                                requestedInput.toIntOrNull()?.takeIf { it in 1..last }?.let(::go)
                            },
                        ),
                    )
                }
                Text(
                    text = "/ $last $unit",
                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                    color = colors.secondary,
                )
                Text(
                    text = "跳转",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Medium,
                    color = colors.ink,
                    modifier = Modifier
                        .clip(PaShapeTokens.xs)
                        .background(colors.rail)
                        .border(1.dp, colors.divider, PaShapeTokens.xs)
                        .clickable {
                            requestedInput.toIntOrNull()?.takeIf { it in 1..last }?.let(::go)
                        }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                )
            }

            IconButton(
                onClick = { go(position + 1) },
                enabled = position < last,
                modifier = Modifier.size(32.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.ChevronRight,
                    contentDescription = "下一$unit",
                    tint = if (position < last) colors.ink else colors.secondary.copy(alpha = 0.4f),
                    modifier = Modifier.size(18.dp),
                )
            }
        }

        if (document.kind == "pptx" && result != null) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = if (showSlideImage) "收起幻灯片图像" else "查看第 $position 页图像",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Medium,
                    color = colors.ink,
                    modifier = Modifier
                        .clip(PaShapeTokens.control)
                        .background(colors.rail)
                        .border(1.dp, colors.controlBorder, PaShapeTokens.control)
                        .clickable {
                            showSlideImage = !showSlideImage
                            slideFailed = false
                        }
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                )
                if (showSlideImage) {
                    if (slideFailed) {
                        Text(
                            text = "无法显示这张幻灯片。下方仍可查看提取的内容。",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.danger,
                        )
                    } else {
                        AsyncImage(
                            model = documentRepository.slideImageUrl(conversationId, fileId, position),
                            contentDescription = "$fileName 第 $position 页",
                            contentScale = ContentScale.Fit,
                            onError = { slideFailed = true },
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 140.dp, max = 260.dp)
                                .clip(PaShapeTokens.control)
                                .background(colors.rail)
                                .border(1.dp, colors.divider, PaShapeTokens.control),
                        )
                    }
                }
            }
        }

        when {
            error != null -> {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = error!!,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.danger,
                        modifier = Modifier.weight(1f),
                    )
                    PaSecondaryButton(text = "重新加载", onClick = { attempt++ })
                }
            }
            result == null -> {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.padding(vertical = 8.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                    Text(
                        text = "正在加载文档…",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
            }
            else -> {
                val segments = result!!.segments
                if (segments.isEmpty()) {
                    Text(
                        text = "此页没有可提取的文本。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                } else {
                    segments.forEach { segment ->
                        DocumentSegmentCard(
                            segment = segment,
                            isTargeted = activeSource == segment.sourceId,
                            targetedCell = if (activeSource == segment.sourceId) targetedCell else null,
                            onCopyLink = { cell -> copySourceLink(segment.sourceId, cell) },
                        )
                    }
                }

                if (pages != null && activeSource != null) {
                    PaSecondaryButton(
                        text = "查看整页文本",
                        onClick = { go(position) },
                    )
                }

                val nextAfter = result!!.nextAfter
                if (pages != null && nextAfter != null) {
                    Row(
                        modifier = Modifier
                            .clip(PaShapeTokens.control)
                            .background(colors.rail)
                            .border(1.dp, colors.controlBorder, PaShapeTokens.control)
                            .clickable { after = nextAfter }
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.ArrowDownward,
                            contentDescription = null,
                            tint = colors.ink,
                            modifier = Modifier.size(15.dp),
                        )
                        Text(
                            text = "本页后续文本",
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.ink,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DocumentSegmentCard(
    segment: DocumentSegment,
    isTargeted: Boolean,
    targetedCell: String?,
    onCopyLink: (String?) -> Unit,
) {
    val colors = PaTheme.colors
    val label = segment.location?.label?.takeIf { it.isNotBlank() } ?: when {
        segment.page != null -> "第 ${segment.page} 页"
        segment.lineStart != null && segment.lineStart == segment.lineEnd -> "第 ${segment.lineStart} 行"
        segment.lineStart != null && segment.lineEnd != null -> "第 ${segment.lineStart}–${segment.lineEnd} 行"
        else -> segment.sourceId
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(if (isTargeted) colors.accentSoft else colors.rail)
            .border(
                width = 1.dp,
                color = if (isTargeted) colors.controlBorderStrong else colors.divider,
                shape = PaShapeTokens.control,
            )
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.secondary,
            )
            Icon(
                imageVector = Icons.Outlined.Link,
                contentDescription = "复制来源链接 $label",
                tint = colors.secondary,
                modifier = Modifier
                    .size(16.dp)
                    .clickable { onCopyLink(null) },
            )
        }

        val headings = segment.location?.heading.orEmpty()
        if (headings.isNotEmpty()) {
            Text(
                text = headings.joinToString(" › "),
                style = MaterialTheme.typography.labelMedium,
                color = colors.ink,
            )
        }

        val rawCells = segment.location?.cells.orEmpty()
        if (rawCells.isNotEmpty()) {
            val hasSheet = !segment.location?.sheet.isNullOrBlank()
            val displayCells = if (hasSheet && !targetedCell.isNullOrBlank() && rawCells.none { it.address == targetedCell }) {
                rawCells + DocumentCell(
                    address = targetedCell,
                    column = targetedCell.replace(Regex("[0-9]+$"), ""),
                    value = "",
                    type = "blank",
                )
            } else {
                rawCells
            }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.xs)
                    .background(colors.surface)
                    .border(1.dp, colors.divider, PaShapeTokens.xs)
                    .horizontalScroll(rememberScrollState()),
            ) {
                Column(modifier = Modifier.width(IntrinsicSize.Max)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(colors.surfaceElevated),
                    ) {
                        Box(
                            modifier = Modifier
                                .widthIn(min = 84.dp, max = 140.dp)
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        ) {
                            Text(
                                text = if (hasSheet) "单元格" else "列",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.ink,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .widthIn(min = 180.dp, max = 320.dp)
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        ) {
                            Text(
                                text = "文件内容",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.ink,
                            )
                        }
                    }

                    displayCells.forEach { cell ->
                        val cellLabel = if (hasSheet) cell.address else cell.column.ifBlank { cell.address }
                        val cellFocused = isTargeted && targetedCell == cell.address
                        HorizontalDivider(color = colors.divider)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(if (cellFocused) colors.warningSurface else colors.surface),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Row(
                                modifier = Modifier
                                    .widthIn(min = 84.dp, max = 140.dp)
                                    .padding(horizontal = 8.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    text = cellLabel,
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontWeight = FontWeight.SemiBold,
                                        fontFeatureSettings = "tnum",
                                    ),
                                    color = colors.ink,
                                )
                                if (hasSheet) {
                                    Icon(
                                        imageVector = Icons.Outlined.Link,
                                        contentDescription = "复制 $cellLabel 来源链接",
                                        tint = colors.secondary,
                                        modifier = Modifier
                                            .size(13.dp)
                                            .clickable { onCopyLink(cell.address) },
                                    )
                                }
                            }
                            Column(
                                modifier = Modifier
                                    .widthIn(min = 180.dp, max = 320.dp)
                                    .padding(horizontal = 8.dp, vertical = 6.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                cell.formula?.takeIf { it.isNotBlank() }?.let { formula ->
                                    Text(
                                        text = "= $formula",
                                        fontFamily = FontFamily.Monospace,
                                        fontSize = 12.sp,
                                        color = colors.ink,
                                    )
                                }
                                val valueText = if (!cell.formula.isNullOrBlank()) {
                                    if (cell.cached == true) {
                                        "文件保存的结果 ${cell.value.ifBlank { "（空）" }}"
                                    } else {
                                        "文件未保存公式结果"
                                    }
                                } else {
                                    cell.value.ifBlank { "（空）" }
                                }
                                Text(
                                    text = valueText,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.ink,
                                )
                                if (hasSheet && cell.type != "blank") {
                                    val typeLabel = buildString {
                                        if (!cell.dateSystem.isNullOrBlank()) {
                                            append("Excel ${cell.dateSystem} 日期序列")
                                        } else {
                                            append(CELL_TYPE_LABELS[cell.type] ?: cell.type)
                                        }
                                        if (!cell.numberFormat.isNullOrBlank()) {
                                            append(" · ")
                                            append(cell.numberFormat)
                                        }
                                    }
                                    Text(
                                        text = typeLabel,
                                        style = MaterialTheme.typography.labelMedium,
                                        color = colors.secondary,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        } else {
            SelectionContainer {
                Text(
                    text = segment.text,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.5.sp,
                    lineHeight = 19.sp,
                    color = colors.ink,
                )
            }
        }
    }
}
