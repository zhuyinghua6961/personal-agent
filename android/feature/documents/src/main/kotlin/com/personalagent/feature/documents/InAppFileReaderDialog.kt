package com.personalagent.feature.documents

import android.graphics.Bitmap
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Color as AndroidColor
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.ZoomIn
import androidx.compose.material.icons.outlined.ZoomOut
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.FileReaderFormat
import com.personalagent.core.model.FileReaderTarget
import com.personalagent.core.model.WorkbookPreviewResponse
import com.personalagent.core.model.resolveFileReaderFormat
import com.personalagent.core.network.DocumentRepository
import com.personalagent.core.network.MediaUploadRepository
import com.personalagent.core.ui.filePresentation
import com.personalagent.core.ui.fileSizeLabel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.roundToInt

private const val WORKBOOK_PAGE_ROWS = 40
private const val WORKBOOK_PAGE_COLS = 12

internal fun excelColumnLabel(oneBasedColumn: Int): String {
    if (oneBasedColumn <= 0) return ""
    var n = oneBasedColumn
    val sb = StringBuilder()
    while (n > 0) {
        val rem = (n - 1) % 26
        sb.append(('A'.code + rem).toChar())
        n = (n - 1) / 26
    }
    return sb.reverse().toString()
}

private class NativePdfSession(private val file: File) {
    private val mutex = Mutex()
    private val descriptor: ParcelFileDescriptor =
        ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    private val renderer: PdfRenderer = PdfRenderer(descriptor)
    private val cache = LruCache<String, Bitmap>(8)

    val pageCount: Int get() = renderer.pageCount

    suspend fun renderPage(pageIndex: Int, targetWidthPx: Int): Bitmap? = withContext(Dispatchers.IO) {
        if (pageIndex < 0 || pageIndex >= renderer.pageCount) return@withContext null
        val clampedWidth = targetWidthPx.coerceIn(640, 2400)
        val bucket = (clampedWidth / 120) * 120
        val cacheKey = "$pageIndex@$bucket"
        cache.get(cacheKey)?.let { if (!it.isRecycled) return@withContext it }

        mutex.withLock {
            cache.get(cacheKey)?.let { if (!it.isRecycled) return@withContext it }
            runCatching {
                renderer.openPage(pageIndex).use { page ->
                    val pageWidth = page.width.coerceAtLeast(1)
                    val pageHeight = page.height.coerceAtLeast(1)
                    val scale = clampedWidth.toFloat() / pageWidth.toFloat()
                    val bitmapWidth = clampedWidth
                    val bitmapHeight = (pageHeight * scale).roundToInt().coerceIn(1, 4800)
                    val bitmap = Bitmap.createBitmap(bitmapWidth, bitmapHeight, Bitmap.Config.ARGB_8888)
                    val canvas = AndroidCanvas(bitmap)
                    canvas.drawColor(AndroidColor.WHITE)
                    page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                    cache.put(cacheKey, bitmap)
                    bitmap
                }
            }.getOrNull()
        }
    }

    fun close() {
        cache.evictAll()
        runCatching { renderer.close() }
        runCatching { descriptor.close() }
    }
}

@Composable
fun InAppFileReaderDialog(
    target: FileReaderTarget,
    documentRepository: DocumentRepository,
    mediaUploadRepository: MediaUploadRepository,
    onDownload: (FileReaderTarget) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val format = remember(target.fileName, target.format) {
        resolveFileReaderFormat(target.fileName, target.format)
    }
    val presentation = remember(target.fileName, target.format) {
        filePresentation(target.fileName, target.format)
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = colors.canvas,
        ) {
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
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    IconButton(onClick = onDismiss) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                            contentDescription = "关闭阅读器",
                            tint = colors.ink,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = target.fileName,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val subtitle = buildString {
                            append(presentation.label)
                            if (target.size > 0L) {
                                append(" · ")
                                append(fileSizeLabel(target.size))
                            }
                        }
                        Text(
                            text = subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.secondary,
                            maxLines = 1,
                        )
                    }
                    IconButton(onClick = { onDownload(target) }) {
                        Icon(
                            imageVector = Icons.Outlined.Download,
                            contentDescription = "下载原件",
                            tint = colors.ink,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
                HorizontalDivider(color = colors.divider)

                when (format) {
                    FileReaderFormat.PDF, FileReaderFormat.DOCX -> {
                        PdfDocumentReaderBody(
                            target = target,
                            isWordConverted = format == FileReaderFormat.DOCX,
                            mediaUploadRepository = mediaUploadRepository,
                            onDownload = { onDownload(target) },
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                        )
                    }

                    FileReaderFormat.XLSX -> {
                        WorkbookReaderBody(
                            target = target,
                            documentRepository = documentRepository,
                            onDownload = { onDownload(target) },
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                        )
                    }

                    FileReaderFormat.UNSUPPORTED, null -> {
                        ReaderUnsupportedBody(
                            message = "当前内置阅读器支持 PDF、Word（.docx）与 Excel（.xlsx）。旧版 .doc / .xls 或其他格式请下载原件查看。",
                            onDownload = { onDownload(target) },
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PdfDocumentReaderBody(
    target: FileReaderTarget,
    isWordConverted: Boolean,
    mediaUploadRepository: MediaUploadRepository,
    onDownload: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()

    var reloadKey by remember(target.conversationId, target.fileId) { mutableIntStateOf(0) }
    var loading by remember(target.conversationId, target.fileId, reloadKey) { mutableStateOf(true) }
    var error by remember(target.conversationId, target.fileId, reloadKey) { mutableStateOf<String?>(null) }
    var pdfFile by remember(target.conversationId, target.fileId, reloadKey) { mutableStateOf<File?>(null) }
    var zoom by remember(target.conversationId, target.fileId) { mutableFloatStateOf(1.0f) }

    LaunchedEffect(target.conversationId, target.fileId, reloadKey) {
        loading = true
        error = null
        pdfFile = null
        mediaUploadRepository.fetchPreviewPdfToCache(
            context = context,
            conversationId = target.conversationId,
            fileId = target.fileId,
        ).onSuccess { file ->
            pdfFile = file
            loading = false
        }.onFailure { err ->
            error = err.message ?: "无法加载文档预览，请重试或下载原件。"
            loading = false
        }
    }

    val sessionResult = remember(pdfFile) {
        pdfFile?.let { file -> runCatching { NativePdfSession(file) } }
    }
    val session = sessionResult?.getOrNull()
    val openError = sessionResult?.exceptionOrNull()?.let { "无法解析此 PDF 文档（可能已加密或损坏），请下载原件查看。" }

    DisposableEffect(session) {
        onDispose { session?.close() }
    }

    val totalPages = session?.pageCount ?: 0
    val currentPage by remember(listState, totalPages) {
        derivedStateOf {
            if (totalPages == 0) 0 else (listState.firstVisibleItemIndex + 1).coerceIn(1, totalPages)
        }
    }

    Column(modifier = modifier) {
        if (loading) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = Modifier.padding(24.dp),
                ) {
                    CircularProgressIndicator(color = colors.ink)
                    Text(
                        text = if (isWordConverted) "正在转换并加载 Word 文档…" else "正在加载 PDF 文档…",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.secondary,
                    )
                }
            }
            return
        }

        val activeError = error ?: openError
        if (activeError != null || session == null || totalPages == 0) {
            ReaderErrorBody(
                message = activeError ?: "该文档没有可显示的页面。",
                onRetry = { reloadKey++ },
                onDownload = onDownload,
                modifier = Modifier.fillMaxSize(),
            )
            return
        }

        // Reader controls bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.rail)
                .padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton(
                    onClick = {
                        val prev = (currentPage - 2).coerceAtLeast(0)
                        scope.launch { listState.animateScrollToItem(prev) }
                    },
                    enabled = currentPage > 1,
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowLeft,
                        contentDescription = "上一页",
                        tint = if (currentPage > 1) colors.ink else colors.secondary.copy(alpha = 0.45f),
                    )
                }
                Text(
                    text = "第 $currentPage / $totalPages 页",
                    style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"),
                    color = colors.ink,
                )
                IconButton(
                    onClick = {
                        val next = currentPage.coerceAtMost(totalPages - 1)
                        scope.launch { listState.animateScrollToItem(next) }
                    },
                    enabled = currentPage < totalPages,
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowRight,
                        contentDescription = "下一页",
                        tint = if (currentPage < totalPages) colors.ink else colors.secondary.copy(alpha = 0.45f),
                    )
                }
            }

            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                IconButton(
                    onClick = { zoom = (zoom - 0.25f).coerceAtLeast(0.75f) },
                    enabled = zoom > 0.75f,
                ) {
                    Icon(
                        imageVector = Icons.Outlined.ZoomOut,
                        contentDescription = "缩小",
                        tint = if (zoom > 0.75f) colors.ink else colors.secondary.copy(alpha = 0.45f),
                        modifier = Modifier.size(18.dp),
                    )
                }
                Text(
                    text = "${(zoom * 100).roundToInt()}%",
                    style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"),
                    color = colors.secondary,
                    modifier = Modifier
                        .clip(PaShapeTokens.control)
                        .clickable { zoom = 1.0f }
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                )
                IconButton(
                    onClick = { zoom = (zoom + 0.25f).coerceAtMost(2.5f) },
                    enabled = zoom < 2.5f,
                ) {
                    Icon(
                        imageVector = Icons.Outlined.ZoomIn,
                        contentDescription = "放大",
                        tint = if (zoom < 2.5f) colors.ink else colors.secondary.copy(alpha = 0.45f),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
        HorizontalDivider(color = colors.divider)

        BoxWithConstraints(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .background(colors.canvas),
        ) {
            val density = LocalDensity.current
            val baseWidthDp = (maxWidth - 24.dp).coerceAtLeast(240.dp)
            val zoomedWidthDp = baseWidthDp * zoom
            val targetRenderPx = with(density) { (zoomedWidthDp.toPx() * 1.35f).roundToInt() }
            val hScroll = rememberScrollState()

            LazyColumn(
                state = listState,
                modifier = Modifier
                    .fillMaxSize()
                    .let { if (zoom > 1.01f) it.horizontalScroll(hScroll) else it },
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                items(count = totalPages, key = { idx -> "pdf-page-$idx" }) { pageIndex ->
                    PdfPageCard(
                        session = session,
                        pageIndex = pageIndex,
                        totalPages = totalPages,
                        displayWidthDp = zoomedWidthDp,
                        targetRenderPx = targetRenderPx,
                    )
                }
            }
        }
    }
}

@Composable
private fun PdfPageCard(
    session: NativePdfSession,
    pageIndex: Int,
    totalPages: Int,
    displayWidthDp: androidx.compose.ui.unit.Dp,
    targetRenderPx: Int,
) {
    val colors = PaTheme.colors
    var bitmap by remember(session, pageIndex, targetRenderPx) { mutableStateOf<Bitmap?>(null) }

    LaunchedEffect(session, pageIndex, targetRenderPx) {
        bitmap = session.renderPage(pageIndex, targetRenderPx)
    }

    Column(
        modifier = Modifier
            .width(displayWidthDp)
            .clip(PaShapeTokens.panel)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.panel),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        val pageBitmap = bitmap
        if (pageBitmap != null && !pageBitmap.isRecycled) {
            Image(
                bitmap = pageBitmap.asImageBitmap(),
                contentDescription = "第 ${pageIndex + 1} 页",
                contentScale = ContentScale.FillWidth,
                modifier = Modifier.fillMaxWidth(),
            )
        } else {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(420.dp),
                contentAlignment = Alignment.Center,
            ) {
                CircularProgressIndicator(
                    color = colors.secondary,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(22.dp),
                )
            }
        }
        HorizontalDivider(color = colors.divider)
        Text(
            text = "${pageIndex + 1} / $totalPages",
            style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
            color = colors.secondary,
            modifier = Modifier.padding(vertical = 4.dp),
        )
    }
}

@Composable
private fun WorkbookReaderBody(
    target: FileReaderTarget,
    documentRepository: DocumentRepository,
    onDownload: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()

    var selectedSheet by remember(target.conversationId, target.fileId) { mutableStateOf<String?>(null) }
    var startRow by remember(target.conversationId, target.fileId) { mutableIntStateOf(1) }
    var startCol by remember(target.conversationId, target.fileId) { mutableIntStateOf(1) }
    var selectedCellAddress by remember(target.conversationId, target.fileId) { mutableStateOf<String?>(null) }
    var selectedCellValue by remember(target.conversationId, target.fileId) { mutableStateOf("") }
    var reloadKey by remember(target.conversationId, target.fileId) { mutableIntStateOf(0) }

    var preview by remember(target.conversationId, target.fileId) { mutableStateOf<WorkbookPreviewResponse?>(null) }
    var loading by remember(target.conversationId, target.fileId) { mutableStateOf(true) }
    var error by remember(target.conversationId, target.fileId) { mutableStateOf<String?>(null) }

    LaunchedEffect(target.conversationId, target.fileId, selectedSheet, startRow, startCol, selectedCellAddress, reloadKey) {
        loading = true
        error = null
        documentRepository.getWorkbookPreview(
            conversationId = target.conversationId,
            fileId = target.fileId,
            sheet = selectedSheet,
            row = startRow,
            column = startCol,
            cell = selectedCellAddress,
        ).onSuccess { result ->
            preview = result
            if (selectedSheet == null && result.sheet.isNotBlank()) {
                selectedSheet = result.sheet
            }
            loading = false
        }.onFailure { err ->
            error = err.message ?: "无法加载表格预览，请重试或下载原件。"
            loading = false
        }
    }

    Column(modifier = modifier) {
        val current = preview
        if (current != null && current.sheets.isNotEmpty()) {
            LazyRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.rail),
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(current.sheets, key = { it }) { sheetName ->
                    val active = sheetName == current.sheet
                    Text(
                        text = sheetName,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (active) colors.onAccent else colors.ink,
                        modifier = Modifier
                            .clip(PaShapeTokens.pill)
                            .background(if (active) colors.accent else colors.surface)
                            .border(1.dp, if (active) colors.accent else colors.controlBorder, PaShapeTokens.pill)
                            .clickable {
                                if (!active) {
                                    selectedSheet = sheetName
                                    startRow = 1
                                    startCol = 1
                                    selectedCellAddress = null
                                    selectedCellValue = ""
                                }
                            }
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                    )
                }
            }
            HorizontalDivider(color = colors.divider)
        }

        if (selectedCellAddress != null) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.surface)
                    .padding(horizontal = 14.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = selectedCellAddress!!,
                        style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace),
                        fontWeight = FontWeight.SemiBold,
                        color = colors.accent,
                    )
                    val formula = current?.cell?.formula
                    if (!formula.isNullOrBlank()) {
                        Text(
                            text = "=${formula.removePrefix("=")}",
                            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                            color = colors.secondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Text(
                    text = selectedCellValue.ifEmpty { "（空单元格）" },
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.ink,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            HorizontalDivider(color = colors.divider)
        }

        if (error != null && current == null) {
            ReaderErrorBody(
                message = error!!,
                onRetry = { reloadKey++ },
                onDownload = onDownload,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
            return
        }

        if (loading && current == null) {
            Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CircularProgressIndicator(color = colors.ink)
                    Text(
                        text = "正在加载工作表…",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.secondary,
                    )
                }
            }
            return
        }

        if (error != null) {
            Box(modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                PaBanner(text = error!!, tone = BannerTone.Error)
            }
        }

        val rows = current?.values.orEmpty()
        val visibleColCount = maxOf(
            rows.maxOfOrNull { it.size } ?: 0,
            ((current?.columns ?: 0) - startCol + 1).coerceIn(0, WORKBOOK_PAGE_COLS),
        )
        if (rows.isEmpty() || visibleColCount == 0) {
            Box(
                modifier = Modifier.weight(1f).fillMaxWidth().padding(24.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = "当前工作表区域没有数据。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.secondary,
                )
            }
        } else {
            val hScroll = rememberScrollState()
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .horizontalScroll(hScroll),
            ) {
                // Column header row
                Row(modifier = Modifier.background(colors.rail)) {
                    Box(
                        modifier = Modifier
                            .width(48.dp)
                            .border(0.5.dp, colors.divider)
                            .padding(vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = "#",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.secondary,
                        )
                    }
                    for (colOffset in 0 until visibleColCount) {
                        val colIndex = startCol + colOffset
                        Box(
                            modifier = Modifier
                                .width(120.dp)
                                .border(0.5.dp, colors.divider)
                                .padding(horizontal = 8.dp, vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = excelColumnLabel(colIndex),
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                fontWeight = FontWeight.SemiBold,
                                color = colors.secondary,
                            )
                        }
                    }
                }

                LazyColumn(modifier = Modifier.weight(1f)) {
                    items(count = rows.size, key = { idx -> "wb-row-${startRow + idx}" }) { rowOffset ->
                        val rowNum = startRow + rowOffset
                        val cells = rows[rowOffset]
                        Row(modifier = Modifier.background(if (rowOffset % 2 == 0) colors.surface else colors.canvas)) {
                            Box(
                                modifier = Modifier
                                    .width(48.dp)
                                    .border(0.5.dp, colors.divider)
                                    .background(colors.rail)
                                    .padding(vertical = 8.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = rowNum.toString(),
                                    style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                                    color = colors.secondary,
                                )
                            }
                            for (colOffset in 0 until visibleColCount) {
                                val colIndex = startCol + colOffset
                                val value = cells.getOrNull(colOffset).orEmpty()
                                val address = "${excelColumnLabel(colIndex)}$rowNum"
                                val selected = address == selectedCellAddress
                                Box(
                                    modifier = Modifier
                                        .width(120.dp)
                                        .background(if (selected) colors.accentSoft else androidx.compose.ui.graphics.Color.Transparent)
                                        .border(
                                            width = if (selected) 1.5.dp else 0.5.dp,
                                            color = if (selected) colors.accent else colors.divider,
                                        )
                                        .clickable {
                                            selectedCellAddress = address
                                            selectedCellValue = value
                                        }
                                        .padding(horizontal = 8.dp, vertical = 8.dp),
                                ) {
                                    Text(
                                        text = value,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.ink,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        // Pagination footer
        if (current != null) {
            HorizontalDivider(color = colors.divider)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.surface)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                val endRow = startRow + rows.size.coerceAtLeast(1) - 1
                val hasPrevRows = startRow > 1
                val hasNextRows = current.hasRows
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    PaSecondaryButton(
                        text = "上页行",
                        onClick = {
                            startRow = (startRow - WORKBOOK_PAGE_ROWS).coerceAtLeast(1)
                            selectedCellAddress = null
                        },
                        enabled = !loading && hasPrevRows,
                    )
                    Text(
                        text = "$startRow–$endRow 行",
                        style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                        color = colors.secondary,
                    )
                    PaSecondaryButton(
                        text = "下页行",
                        onClick = {
                            startRow += WORKBOOK_PAGE_ROWS
                            selectedCellAddress = null
                        },
                        enabled = !loading && hasNextRows,
                    )
                }

                val hasPrevCols = startCol > 1
                val hasNextCols = startCol + WORKBOOK_PAGE_COLS <= current.columns
                if (hasPrevCols || hasNextCols) {
                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                        IconButton(
                            onClick = {
                                startCol = (startCol - WORKBOOK_PAGE_COLS).coerceAtLeast(1)
                                selectedCellAddress = null
                            },
                            enabled = !loading && hasPrevCols,
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowLeft,
                                contentDescription = "向左翻列",
                                tint = if (hasPrevCols) colors.ink else colors.secondary.copy(alpha = 0.45f),
                            )
                        }
                        IconButton(
                            onClick = {
                                startCol += WORKBOOK_PAGE_COLS
                                selectedCellAddress = null
                            },
                            enabled = !loading && hasNextCols,
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Outlined.KeyboardArrowRight,
                                contentDescription = "向右翻列",
                                tint = if (hasNextCols) colors.ink else colors.secondary.copy(alpha = 0.45f),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ReaderErrorBody(
    message: String,
    onRetry: () -> Unit,
    onDownload: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    Box(modifier = modifier.padding(24.dp), contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier
                .widthIn(max = 360.dp)
                .clip(PaShapeTokens.panel)
                .background(colors.surface)
                .border(1.dp, colors.divider, PaShapeTokens.panel)
                .padding(20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.ink,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                PaSecondaryButton(text = "重试", onClick = onRetry)
                PaPrimaryButton(text = "下载原件", onClick = onDownload)
            }
        }
    }
}

@Composable
private fun ReaderUnsupportedBody(
    message: String,
    onDownload: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    Box(modifier = modifier.padding(24.dp), contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier
                .widthIn(max = 360.dp)
                .clip(PaShapeTokens.panel)
                .background(colors.surface)
                .border(1.dp, colors.divider, PaShapeTokens.panel)
                .padding(20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.ink,
            )
            PaPrimaryButton(text = "下载原件", onClick = onDownload)
        }
    }
}
