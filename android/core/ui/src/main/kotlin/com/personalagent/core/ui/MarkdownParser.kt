package com.personalagent.core.ui

import com.personalagent.core.model.WebSource
import java.net.URI

sealed interface MarkdownBlock {
    data class Heading(val level: Int, val inlines: List<MarkdownInline>) : MarkdownBlock
    data class Paragraph(val inlines: List<MarkdownInline>) : MarkdownBlock
    data class CodeBlock(val language: String, val code: String) : MarkdownBlock
    data class Blockquote(val blocks: List<MarkdownBlock>) : MarkdownBlock
    data class BulletList(val items: List<List<MarkdownInline>>) : MarkdownBlock
    data class OrderedList(val start: Int, val items: List<List<MarkdownInline>>) : MarkdownBlock
    data class Table(val headers: List<List<MarkdownInline>>, val rows: List<List<List<MarkdownInline>>>) : MarkdownBlock
    data object HorizontalRule : MarkdownBlock
}

sealed interface MarkdownInline {
    data class Plain(val text: String) : MarkdownInline
    data class Bold(val children: List<MarkdownInline>) : MarkdownInline
    data class Italic(val children: List<MarkdownInline>) : MarkdownInline
    data class Strikethrough(val children: List<MarkdownInline>) : MarkdownInline
    data class Code(val text: String) : MarkdownInline
    data class Link(val label: String, val url: String) : MarkdownInline
}

object MarkdownLinks {
    private val UUID_PATTERN = Regex("^[\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12}$", RegexOption.IGNORE_CASE)

    fun safeExternalUrl(value: String, allowMail: Boolean = false): String = runCatching {
        val uri = URI(value.trim())
        val scheme = uri.scheme?.lowercase() ?: return ""
        val validScheme = scheme == "http" || scheme == "https" || (allowMail && scheme == "mailto")
        if (!validScheme || uri.userInfo != null) "" else uri.toString()
    }.getOrDefault("")

    fun isDocumentLocationLink(value: String): Boolean {
        if (!value.startsWith("/?")) return false
        val params = value.substring(2).split('&').associate { pair ->
            val idx = pair.indexOf('=')
            if (idx < 0) pair to "" else pair.substring(0, idx) to pair.substring(idx + 1)
        }
        val conv = params["conversation"].orEmpty()
        val att = params["attachment"].orEmpty()
        return UUID_PATTERN.matches(conv) && UUID_PATTERN.matches(att)
    }

    fun snapshotForLink(href: String, sources: List<WebSource>): WebSource? {
        val safe = safeExternalUrl(href)
        if (safe.isEmpty()) return null
        val hashIdx = safe.indexOf('#')
        val baseUrl = if (hashIdx >= 0) safe.substring(0, hashIdx) else safe
        val fragment = if (hashIdx >= 0) safe.substring(hashIdx + 1) else ""
        val matches = sources.filter { source ->
            val src = safeExternalUrl(source.url)
            val srcBase = src.substringBefore('#')
            srcBase == baseUrl
        }
        if (fragment.startsWith("snapshot-")) {
            val targetId = fragment.removePrefix("snapshot-")
            return matches.firstOrNull { it.snapshotId == targetId }
        }
        if (matches.size == 1 && !matches.first().snapshotId.isNullOrBlank()) {
            return matches.first()
        }
        return null
    }
}

object MarkdownParser {
    private val HEADING_REGEX = Regex("""^(#{1,6})\s+(.+)$""")
    private val FENCE_REGEX = Regex("""^(`{3,}|~{3,})\s*([\w-]*).*$""")
    private val RULE_REGEX = Regex("""^\s*(?:[-*_]\s*){3,}$""")
    private val BULLET_REGEX = Regex("""^\s*[-*+]\s+(.+)$""")
    private val ORDERED_REGEX = Regex("""^\s*(\d+)[.)]\s+(.+)$""")
    private val TABLE_SEP_REGEX = Regex("""^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$""")

    fun parse(markdown: String): List<MarkdownBlock> {
        val lines = markdown.replace("\r\n", "\n").split('\n')
        return parseLines(lines)
    }

    private fun parseLines(lines: List<String>): List<MarkdownBlock> {
        val blocks = mutableListOf<MarkdownBlock>()
        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            if (line.isBlank()) {
                i++
                continue
            }

            // Fenced code block (including unclosed block during streaming!)
            val fence = FENCE_REGEX.matchEntire(line.trimStart())
            if (fence != null) {
                val markerChar = fence.groupValues[1][0]
                val markerLen = fence.groupValues[1].length
                val lang = fence.groupValues[2]
                val codeLines = mutableListOf<String>()
                i++
                while (i < lines.size) {
                    val trimmed = lines[i].trim()
                    if (trimmed.length >= markerLen && trimmed.all { it == markerChar }) {
                        i++
                        break
                    }
                    codeLines.add(lines[i])
                    i++
                }
                blocks.add(MarkdownBlock.CodeBlock(language = lang, code = codeLines.joinToString("\n")))
                continue
            }

            // Horizontal rule
            if (RULE_REGEX.matches(line)) {
                blocks.add(MarkdownBlock.HorizontalRule)
                i++
                continue
            }

            // ATX Heading
            val heading = HEADING_REGEX.matchEntire(line.trimStart())
            if (heading != null) {
                val level = heading.groupValues[1].length
                val text = heading.groupValues[2].trimEnd('#').trim()
                blocks.add(MarkdownBlock.Heading(level, parseInlines(text)))
                i++
                continue
            }

            // Blockquote
            if (line.trimStart().startsWith(">")) {
                val quoteLines = mutableListOf<String>()
                while (i < lines.size && lines[i].trimStart().startsWith(">")) {
                    quoteLines.add(lines[i].trimStart().removePrefix(">").removePrefix(" "))
                    i++
                }
                blocks.add(MarkdownBlock.Blockquote(parseLines(quoteLines)))
                continue
            }

            // GFM Table
            if (line.contains('|') && i + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[i + 1])) {
                val headers = splitTableRow(line).map(::parseInlines)
                i += 2
                val rows = mutableListOf<List<List<MarkdownInline>>>()
                while (i < lines.size && lines[i].isNotBlank() && lines[i].contains('|')) {
                    val cells = splitTableRow(lines[i]).map(::parseInlines)
                    rows.add(cells)
                    i++
                }
                blocks.add(MarkdownBlock.Table(headers, rows))
                continue
            }

            // Bullet list
            if (BULLET_REGEX.matches(line)) {
                val items = mutableListOf<List<MarkdownInline>>()
                while (i < lines.size) {
                    val m = BULLET_REGEX.matchEntire(lines[i]) ?: break
                    items.add(parseInlines(m.groupValues[1].trim()))
                    i++
                }
                blocks.add(MarkdownBlock.BulletList(items))
                continue
            }

            // Ordered list
            val firstOrdered = ORDERED_REGEX.matchEntire(line)
            if (firstOrdered != null) {
                val startNum = firstOrdered.groupValues[1].toIntOrNull() ?: 1
                val items = mutableListOf<List<MarkdownInline>>()
                while (i < lines.size) {
                    val m = ORDERED_REGEX.matchEntire(lines[i]) ?: break
                    items.add(parseInlines(m.groupValues[2].trim()))
                    i++
                }
                blocks.add(MarkdownBlock.OrderedList(startNum, items))
                continue
            }

            // Paragraph
            val paraLines = mutableListOf<String>()
            while (i < lines.size && lines[i].isNotBlank() && !startsNewBlock(lines, i)) {
                paraLines.add(lines[i].trimEnd())
                i++
            }
            if (paraLines.isNotEmpty()) {
                blocks.add(MarkdownBlock.Paragraph(parseInlines(paraLines.joinToString("\n"))))
            } else {
                i++
            }
        }
        return blocks
    }

    private fun startsNewBlock(lines: List<String>, index: Int): Boolean {
        val line = lines[index]
        return FENCE_REGEX.matches(line.trimStart()) ||
            RULE_REGEX.matches(line) ||
            HEADING_REGEX.matches(line.trimStart()) ||
            line.trimStart().startsWith(">") ||
            BULLET_REGEX.matches(line) ||
            ORDERED_REGEX.matches(line) ||
            (line.contains('|') && index + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[index + 1]))
    }

    private fun splitTableRow(row: String): List<String> {
        val trimmed = row.trim().removePrefix("|").removeSuffix("|")
        return trimmed.split('|').map { it.trim() }
    }

    private val INLINE_TOKEN_REGEX = Regex(
        """`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*]+)\*|_([^_]+)_""",
    )

    fun parseInlines(text: String): List<MarkdownInline> {
        if (text.isEmpty()) return emptyList()
        val result = mutableListOf<MarkdownInline>()
        var cursor = 0
        for (match in INLINE_TOKEN_REGEX.findAll(text)) {
            if (match.range.first > cursor) {
                result.add(MarkdownInline.Plain(text.substring(cursor, match.range.first)))
            }
            when {
                match.groups[1] != null -> result.add(MarkdownInline.Code(match.groups[1]!!.value))
                match.groups[2] != null && match.groups[3] != null ->
                    result.add(MarkdownInline.Link(match.groups[2]!!.value, match.groups[3]!!.value))
                match.groups[4] != null -> result.add(MarkdownInline.Bold(parseInlines(match.groups[4]!!.value)))
                match.groups[5] != null -> result.add(MarkdownInline.Bold(parseInlines(match.groups[5]!!.value)))
                match.groups[6] != null -> result.add(MarkdownInline.Strikethrough(parseInlines(match.groups[6]!!.value)))
                match.groups[7] != null -> result.add(MarkdownInline.Italic(parseInlines(match.groups[7]!!.value)))
                match.groups[8] != null -> result.add(MarkdownInline.Italic(parseInlines(match.groups[8]!!.value)))
            }
            cursor = match.range.last + 1
        }
        if (cursor < text.length) {
            result.add(MarkdownInline.Plain(text.substring(cursor)))
        }
        return result
    }
}
