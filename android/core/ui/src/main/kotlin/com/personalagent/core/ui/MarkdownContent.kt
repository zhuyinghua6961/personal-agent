package com.personalagent.core.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.theme.PaColors
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.WebSource
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
fun MarkdownContent(
    content: String,
    modifier: Modifier = Modifier,
    highlightCode: Boolean = true,
    webSources: List<WebSource> = emptyList(),
    citationUrls: List<String>? = null,
    onOpenExternalUrl: (String) -> Unit = {},
    onOpenWebSnapshot: (WebSource) -> Unit = {},
    onOpenDocumentLink: (String) -> Unit = {},
    onCodeCopied: (String) -> Unit = {},
) {
    val blocks = remember(content) { MarkdownParser.parse(content) }
    val colors = PaTheme.colors

    SelectionContainer(modifier = modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            blocks.forEach { block ->
                RenderBlock(
                    block = block,
                    colors = colors,
                    highlightCode = highlightCode,
                    webSources = webSources,
                    citationUrls = citationUrls,
                    onOpenExternalUrl = onOpenExternalUrl,
                    onOpenWebSnapshot = onOpenWebSnapshot,
                    onOpenDocumentLink = onOpenDocumentLink,
                    onCodeCopied = onCodeCopied,
                )
            }
        }
    }
}

@Composable
private fun RenderBlock(
    block: MarkdownBlock,
    colors: PaColors,
    highlightCode: Boolean,
    webSources: List<WebSource>,
    citationUrls: List<String>?,
    onOpenExternalUrl: (String) -> Unit,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenDocumentLink: (String) -> Unit,
    onCodeCopied: (String) -> Unit,
) {
    when (block) {
        is MarkdownBlock.Heading -> {
            val style = when (block.level) {
                1 -> MaterialTheme.typography.headlineSmall
                2 -> MaterialTheme.typography.titleMedium.copy(fontSize = 18.sp)
                else -> MaterialTheme.typography.titleMedium
            }
            InlineText(
                inlines = block.inlines,
                style = style.copy(color = colors.ink),
                colors = colors,
                webSources = webSources,
                citationUrls = citationUrls,
                onOpenExternalUrl = onOpenExternalUrl,
                onOpenWebSnapshot = onOpenWebSnapshot,
                onOpenDocumentLink = onOpenDocumentLink,
            )
        }

        is MarkdownBlock.Paragraph -> {
            InlineText(
                inlines = block.inlines,
                style = MaterialTheme.typography.bodyLarge.copy(color = colors.ink),
                colors = colors,
                webSources = webSources,
                citationUrls = citationUrls,
                onOpenExternalUrl = onOpenExternalUrl,
                onOpenWebSnapshot = onOpenWebSnapshot,
                onOpenDocumentLink = onOpenDocumentLink,
            )
        }

        is MarkdownBlock.CodeBlock -> {
            CodeCard(
                language = block.language,
                code = block.code,
                highlightCode = highlightCode,
                colors = colors,
                onCodeCopied = onCodeCopied,
            )
        }

        is MarkdownBlock.Blockquote -> {
            val borderColor = colors.controlBorderStrong
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .drawBehind {
                        drawLine(
                            color = borderColor,
                            start = Offset(0f, 0f),
                            end = Offset(0f, size.height),
                            strokeWidth = 3.dp.toPx(),
                        )
                    }
                    .padding(start = 12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                block.blocks.forEach { inner ->
                    RenderBlock(
                        block = inner,
                        colors = colors,
                        highlightCode = highlightCode,
                        webSources = webSources,
                        citationUrls = citationUrls,
                        onOpenExternalUrl = onOpenExternalUrl,
                        onOpenWebSnapshot = onOpenWebSnapshot,
                        onOpenDocumentLink = onOpenDocumentLink,
                        onCodeCopied = onCodeCopied,
                    )
                }
            }
        }

        is MarkdownBlock.BulletList -> {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                block.items.forEach { item ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Text(
                            text = "•",
                            style = MaterialTheme.typography.bodyLarge,
                            color = colors.secondary,
                            modifier = Modifier.padding(start = 4.dp),
                        )
                        InlineText(
                            inlines = item,
                            style = MaterialTheme.typography.bodyLarge.copy(color = colors.ink),
                            colors = colors,
                            webSources = webSources,
                            citationUrls = citationUrls,
                            onOpenExternalUrl = onOpenExternalUrl,
                            onOpenWebSnapshot = onOpenWebSnapshot,
                            onOpenDocumentLink = onOpenDocumentLink,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }

        is MarkdownBlock.OrderedList -> {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                block.items.forEachIndexed { idx, item ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Text(
                            text = "${block.start + idx}.",
                            style = MaterialTheme.typography.bodyLarge.copy(fontFeatureSettings = "tnum"),
                            color = colors.secondary,
                            modifier = Modifier.padding(start = 2.dp),
                        )
                        InlineText(
                            inlines = item,
                            style = MaterialTheme.typography.bodyLarge.copy(color = colors.ink),
                            colors = colors,
                            webSources = webSources,
                            citationUrls = citationUrls,
                            onOpenExternalUrl = onOpenExternalUrl,
                            onOpenWebSnapshot = onOpenWebSnapshot,
                            onOpenDocumentLink = onOpenDocumentLink,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }

        is MarkdownBlock.Table -> {
            GfmTable(
                table = block,
                colors = colors,
                webSources = webSources,
                citationUrls = citationUrls,
                onOpenExternalUrl = onOpenExternalUrl,
                onOpenWebSnapshot = onOpenWebSnapshot,
                onOpenDocumentLink = onOpenDocumentLink,
            )
        }

        MarkdownBlock.HorizontalRule -> {
            HorizontalDivider(color = colors.divider)
        }
    }
}

@Composable
private fun CodeCard(
    language: String,
    code: String,
    highlightCode: Boolean,
    colors: PaColors,
    onCodeCopied: (String) -> Unit,
) {
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }

    val rendered by produceState(
        initialValue = AnnotatedString(code),
        key1 = code,
        key2 = language,
        key3 = highlightCode to colors.isDark,
    ) {
        value = if (highlightCode && SyntaxHighlighter.isSupported(language)) {
            withContext(Dispatchers.Default) {
                SyntaxHighlighter.highlight(code, language, colors.isDark)
            }
        } else {
            AnnotatedString(code)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.surfaceElevated.copy(alpha = 0.6f))
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = language.ifBlank { "text" },
                style = MaterialTheme.typography.labelMedium,
                fontFamily = FontFamily.Monospace,
                color = colors.secondary,
            )
            Row(
                modifier = Modifier
                    .clip(PaShapeTokens.xs)
                    .clickable {
                        clipboard.setText(AnnotatedString(code))
                        copied = true
                        onCodeCopied("代码已复制")
                        scope.launch {
                            delay(1_800)
                            copied = false
                        }
                    }
                    .padding(horizontal = 6.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(
                    imageVector = if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
                    contentDescription = "复制代码",
                    tint = colors.secondary,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = if (copied) "已复制" else "复制",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.secondary,
                )
            }
        }
        HorizontalDivider(color = colors.divider)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(12.dp),
        ) {
            Text(
                text = rendered,
                fontFamily = FontFamily.Monospace,
                fontSize = 13.sp,
                lineHeight = 20.sp,
                color = colors.ink,
                softWrap = false,
            )
        }
    }
}

@Composable
private fun GfmTable(
    table: MarkdownBlock.Table,
    colors: PaColors,
    webSources: List<WebSource>,
    citationUrls: List<String>?,
    onOpenExternalUrl: (String) -> Unit,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenDocumentLink: (String) -> Unit,
) {
    val columnCount = maxOf(table.headers.size, table.rows.maxOfOrNull { it.size } ?: 0)
    if (columnCount == 0) return

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .border(1.dp, colors.divider, PaShapeTokens.control)
            .horizontalScroll(rememberScrollState()),
    ) {
        Column(modifier = Modifier.width(IntrinsicSize.Max)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.rail),
            ) {
                for (c in 0 until columnCount) {
                    val cell = table.headers.getOrNull(c).orEmpty()
                    Box(
                        modifier = Modifier
                            .widthIn(min = 104.dp, max = 240.dp)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    ) {
                        InlineText(
                            inlines = cell,
                            style = MaterialTheme.typography.bodyMedium.copy(
                                color = colors.ink,
                                fontWeight = FontWeight.SemiBold,
                            ),
                            colors = colors,
                            webSources = webSources,
                            citationUrls = citationUrls,
                            onOpenExternalUrl = onOpenExternalUrl,
                            onOpenWebSnapshot = onOpenWebSnapshot,
                            onOpenDocumentLink = onOpenDocumentLink,
                        )
                    }
                }
            }
            table.rows.forEach { row ->
                HorizontalDivider(color = colors.divider)
                Row(modifier = Modifier.fillMaxWidth()) {
                    for (c in 0 until columnCount) {
                        val cell = row.getOrNull(c).orEmpty()
                        Box(
                            modifier = Modifier
                                .widthIn(min = 104.dp, max = 240.dp)
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        ) {
                            InlineText(
                                inlines = cell,
                                style = MaterialTheme.typography.bodyMedium.copy(color = colors.ink),
                                colors = colors,
                                webSources = webSources,
                                citationUrls = citationUrls,
                                onOpenExternalUrl = onOpenExternalUrl,
                                onOpenWebSnapshot = onOpenWebSnapshot,
                                onOpenDocumentLink = onOpenDocumentLink,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun InlineText(
    inlines: List<MarkdownInline>,
    style: TextStyle,
    colors: PaColors,
    webSources: List<WebSource>,
    citationUrls: List<String>?,
    onOpenExternalUrl: (String) -> Unit,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenDocumentLink: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val annotated = remember(inlines, colors, webSources, citationUrls) {
        buildAnnotatedString {
            appendInlines(
                inlines = inlines,
                colors = colors,
                webSources = webSources,
                citationUrls = citationUrls,
                onOpenExternalUrl = onOpenExternalUrl,
                onOpenWebSnapshot = onOpenWebSnapshot,
                onOpenDocumentLink = onOpenDocumentLink,
            )
        }
    }
    Text(text = annotated, style = style, modifier = modifier)
}

private fun AnnotatedString.Builder.appendInlines(
    inlines: List<MarkdownInline>,
    colors: PaColors,
    webSources: List<WebSource>,
    citationUrls: List<String>?,
    onOpenExternalUrl: (String) -> Unit,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenDocumentLink: (String) -> Unit,
) {
    for (node in inlines) {
        when (node) {
            is MarkdownInline.Plain -> append(node.text)
            is MarkdownInline.Bold -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                appendInlines(node.children, colors, webSources, citationUrls, onOpenExternalUrl, onOpenWebSnapshot, onOpenDocumentLink)
            }
            is MarkdownInline.Italic -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                appendInlines(node.children, colors, webSources, citationUrls, onOpenExternalUrl, onOpenWebSnapshot, onOpenDocumentLink)
            }
            is MarkdownInline.Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                appendInlines(node.children, colors, webSources, citationUrls, onOpenExternalUrl, onOpenWebSnapshot, onOpenDocumentLink)
            }
            is MarkdownInline.Code -> withStyle(
                SpanStyle(
                    fontFamily = FontFamily.Monospace,
                    background = colors.accentSoft,
                    fontSize = 13.sp,
                ),
            ) {
                append(" ${node.text} ")
            }
            is MarkdownInline.Link -> {
                val allowed = citationUrls == null || citationUrls.contains(node.url)
                val docLink = allowed && MarkdownLinks.isDocumentLocationLink(node.url)
                val snapshot = if (allowed) MarkdownLinks.snapshotForLink(node.url, webSources) else null
                val external = if (allowed) MarkdownLinks.safeExternalUrl(node.url, allowMail = true) else ""
                val linkStyle = TextLinkStyles(
                    style = SpanStyle(
                        color = colors.ink,
                        textDecoration = TextDecoration.Underline,
                        fontWeight = FontWeight.Medium,
                    ),
                )
                when {
                    snapshot != null -> withLink(
                        LinkAnnotation.Clickable(tag = "snapshot", styles = linkStyle) { onOpenWebSnapshot(snapshot) },
                    ) { append(node.label) }
                    docLink -> withLink(
                        LinkAnnotation.Clickable(tag = "doc", styles = linkStyle) { onOpenDocumentLink(node.url) },
                    ) { append(node.label) }
                    external.isNotEmpty() -> withLink(
                        LinkAnnotation.Clickable(tag = "ext", styles = linkStyle) { onOpenExternalUrl(external) },
                    ) { append(node.label) }
                    else -> append(node.label)
                }
            }
        }
    }
}
