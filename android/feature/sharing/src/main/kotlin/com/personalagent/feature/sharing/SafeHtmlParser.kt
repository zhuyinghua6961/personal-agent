package com.personalagent.feature.sharing

/**
 * Pure Kotlin structural HTML parser for server-sanitized share preview HTML
 * (zero WebView). Server strips all attributes and escapes text before storage.
 */
sealed interface SafeHtmlBlock {
    data class Heading(val level: Int, val text: String) : SafeHtmlBlock
    data class Paragraph(val text: String) : SafeHtmlBlock
    data class CodeBlock(val code: String) : SafeHtmlBlock
    data class Quote(val text: String) : SafeHtmlBlock
    data class ListBlock(val ordered: Boolean, val items: List<String>) : SafeHtmlBlock
    data class Table(val headers: List<String>, val rows: List<List<String>>) : SafeHtmlBlock
    data object Rule : SafeHtmlBlock
}

object SafeHtmlParser {
    private val BLOCK_TAG_REGEX = Regex(
        "<(h[1-6]|p|pre|blockquote|ul|ol|table|hr)\\b[^>]*>(.*?)</\\1>|<hr\\s*/?>",
        setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL),
    )
    private val LI_REGEX = Regex("<li\\b[^>]*>(.*?)</li>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val TR_REGEX = Regex("<tr\\b[^>]*>(.*?)</tr>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val CELL_REGEX = Regex("<(th|td)\\b[^>]*>(.*?)</\\1>", setOf(RegexOption.IGNORE_CASE, RegexOption.DOT_MATCHES_ALL))
    private val BR_REGEX = Regex("<br\\s*/?>", RegexOption.IGNORE_CASE)
    private val ANY_TAG_REGEX = Regex("<[^>]+>")
    private val NUMERIC_ENTITY_REGEX = Regex("&#(x?[0-9a-fA-F]+);")

    fun parse(html: String): List<SafeHtmlBlock> {
        val blocks = mutableListOf<SafeHtmlBlock>()
        var lastEnd = 0
        for (match in BLOCK_TAG_REGEX.findAll(html)) {
            if (match.range.first > lastEnd) {
                val loose = stripTagsAndDecode(html.substring(lastEnd, match.range.first)).trim()
                if (loose.isNotEmpty()) blocks += SafeHtmlBlock.Paragraph(loose)
            }
            val full = match.value
            if (full.startsWith("<hr", ignoreCase = true)) {
                blocks += SafeHtmlBlock.Rule
            } else {
                val tag = match.groupValues[1].lowercase()
                val inner = match.groupValues[2]
                when {
                    tag.startsWith("h") -> {
                        val level = tag.drop(1).toIntOrNull()?.coerceIn(1, 6) ?: 3
                        val text = stripTagsAndDecode(inner).trim()
                        if (text.isNotEmpty()) blocks += SafeHtmlBlock.Heading(level, text)
                    }
                    tag == "p" -> {
                        val text = stripTagsAndDecode(inner).trim()
                        if (text.isNotEmpty()) blocks += SafeHtmlBlock.Paragraph(text)
                    }
                    tag == "pre" -> {
                        val code = decodeEntities(inner.replace(ANY_TAG_REGEX, ""))
                        if (code.isNotEmpty()) blocks += SafeHtmlBlock.CodeBlock(code.trimEnd('\n'))
                    }
                    tag == "blockquote" -> {
                        val text = stripTagsAndDecode(inner).trim()
                        if (text.isNotEmpty()) blocks += SafeHtmlBlock.Quote(text)
                    }
                    tag == "ul" || tag == "ol" -> {
                        val items = LI_REGEX.findAll(inner)
                            .map { stripTagsAndDecode(it.groupValues[1]).trim() }
                            .filter { it.isNotEmpty() }
                            .toList()
                        if (items.isNotEmpty()) blocks += SafeHtmlBlock.ListBlock(ordered = tag == "ol", items = items)
                    }
                    tag == "table" -> {
                        val headers = mutableListOf<String>()
                        val rows = mutableListOf<List<String>>()
                        TR_REGEX.findAll(inner).forEach { rowMatch ->
                            val cells = CELL_REGEX.findAll(rowMatch.groupValues[1]).toList()
                            if (cells.isEmpty()) return@forEach
                            val isHeaderRow = headers.isEmpty() && cells.all { it.groupValues[1].equals("th", ignoreCase = true) }
                            val values = cells.map { stripTagsAndDecode(it.groupValues[2]).trim() }
                            if (isHeaderRow) headers.addAll(values) else rows.add(values)
                        }
                        if (headers.isNotEmpty() || rows.isNotEmpty()) {
                            blocks += SafeHtmlBlock.Table(headers, rows)
                        }
                    }
                }
            }
            lastEnd = match.range.last + 1
        }
        if (lastEnd < html.length) {
            val tail = stripTagsAndDecode(html.substring(lastEnd)).trim()
            if (tail.isNotEmpty()) blocks += SafeHtmlBlock.Paragraph(tail)
        }
        return blocks
    }

    fun stripTagsAndDecode(fragment: String): String {
        val withBreaks = BR_REGEX.replace(fragment, "\n")
        val withoutTags = ANY_TAG_REGEX.replace(withBreaks, "")
        return decodeEntities(withoutTags)
    }

    fun decodeEntities(input: String): String {
        val named = input
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&apos;", "'")
            .replace("&nbsp;", " ")
            .replace("&amp;", "&")
        return NUMERIC_ENTITY_REGEX.replace(named) { m ->
            val raw = m.groupValues[1]
            val codePoint = if (raw.startsWith("x", ignoreCase = true)) {
                raw.drop(1).toIntOrNull(16)
            } else {
                raw.toIntOrNull(10)
            }
            if (codePoint != null && Character.isValidCodePoint(codePoint)) {
                String(Character.toChars(codePoint))
            } else {
                m.value
            }
        }
    }
}
