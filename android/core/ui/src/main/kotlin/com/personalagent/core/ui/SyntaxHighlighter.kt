package com.personalagent.core.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight

/**
 * Lightweight 12-language native syntax highlighter aligned with AnswerMarkdown.tsx:
 * javascript/typescript/python/go/bash/json/sql/css/xml-html/yaml/markdown/diff.
 */
object SyntaxHighlighter {
    private const val MAX_HIGHLIGHT_CHARS = 50_000

    private data class Palette(
        val keyword: Color,
        val string: Color,
        val comment: Color,
        val number: Color,
        val property: Color,
        val addition: Color,
        val deletion: Color,
    )

    private val LightPalette = Palette(
        keyword = Color(0xFF7C3AED),
        string = Color(0xFF0D7A52),
        comment = Color(0xFF71717A),
        number = Color(0xFFB45309),
        property = Color(0xFF0369A1),
        addition = Color(0xFF0D7A52),
        deletion = Color(0xFFDC2626),
    )

    private val DarkPalette = Palette(
        keyword = Color(0xFFC4B5FD),
        string = Color(0xFF6EE7B7),
        comment = Color(0xFF9CA3AF),
        number = Color(0xFFFCD34D),
        property = Color(0xFF7DD3FC),
        addition = Color(0xFF34D399),
        deletion = Color(0xFFF87171),
    )

    private val aliasMap = mapOf(
        "js" to "javascript", "jsx" to "javascript", "javascript" to "javascript",
        "ts" to "typescript", "tsx" to "typescript", "typescript" to "typescript",
        "py" to "python", "python" to "python",
        "go" to "go", "golang" to "go",
        "sh" to "bash", "shell" to "bash", "zsh" to "bash", "bash" to "bash",
        "json" to "json",
        "sql" to "sql",
        "css" to "css",
        "html" to "xml", "xml" to "xml",
        "yml" to "yaml", "yaml" to "yaml",
        "md" to "markdown", "markdown" to "markdown",
        "diff" to "diff",
    )

    private val keywordsByLang: Map<String, Set<String>> = mapOf(
        "javascript" to setOf("async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "do", "else", "export", "extends", "false", "finally", "for", "from", "function", "if", "import", "in", "instanceof", "let", "new", "null", "of", "return", "static", "super", "switch", "this", "throw", "true", "try", "typeof", "undefined", "var", "void", "while", "yield"),
        "typescript" to setOf("abstract", "any", "as", "async", "await", "boolean", "break", "case", "catch", "class", "const", "continue", "default", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function", "if", "implements", "import", "in", "interface", "is", "keyof", "let", "never", "new", "null", "number", "of", "private", "protected", "public", "readonly", "return", "static", "string", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "unknown", "void", "while"),
        "python" to setOf("False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield"),
        "go" to setOf("break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "false", "for", "func", "go", "goto", "if", "import", "interface", "map", "nil", "package", "range", "return", "select", "struct", "switch", "true", "type", "var"),
        "bash" to setOf("case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if", "in", "local", "readonly", "return", "then", "until", "while"),
        "sql" to setOf("SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "INDEX", "ALTER", "DROP", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON", "AS", "AND", "OR", "NOT", "NULL", "IS", "IN", "ORDER", "BY", "GROUP", "HAVING", "LIMIT", "OFFSET", "DISTINCT", "UNION", "CASE", "WHEN", "THEN", "ELSE", "END", "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "BEGIN", "COMMIT", "ROLLBACK", "RETURNING", "TRUE", "FALSE"),
        "json" to setOf("true", "false", "null"),
    )

    fun normalizeLanguage(language: String): String = aliasMap[language.trim().lowercase()] ?: ""

    fun isSupported(language: String): Boolean = normalizeLanguage(language).isNotEmpty()

    fun highlight(code: String, language: String, isDark: Boolean): AnnotatedString {
        val canonical = normalizeLanguage(language)
        if (canonical.isEmpty() || code.length > MAX_HIGHLIGHT_CHARS) {
            return AnnotatedString(code)
        }
        val palette = if (isDark) DarkPalette else LightPalette
        return when (canonical) {
            "diff" -> highlightDiff(code, palette)
            "yaml" -> highlightYaml(code, palette)
            "xml" -> highlightXml(code, palette)
            "css" -> highlightCss(code, palette)
            "markdown" -> highlightMarkdown(code, palette)
            else -> highlightGeneric(code, canonical, palette)
        }
    }

    private fun highlightDiff(code: String, palette: Palette): AnnotatedString = buildAnnotatedString {
        append(code)
        var offset = 0
        for (line in code.split('\n')) {
            val end = offset + line.length
            when {
                line.startsWith("+") && !line.startsWith("+++") ->
                    addStyle(SpanStyle(color = palette.addition), offset, end)
                line.startsWith("-") && !line.startsWith("---") ->
                    addStyle(SpanStyle(color = palette.deletion), offset, end)
                line.startsWith("@@") ->
                    addStyle(SpanStyle(color = palette.keyword, fontWeight = FontWeight.Medium), offset, end)
            }
            offset = end + 1
        }
    }

    private fun highlightYaml(code: String, palette: Palette): AnnotatedString = buildAnnotatedString {
        append(code)
        val keyRegex = Regex("""^(\s*-?\s*)([\w.-]+)(:)""", RegexOption.MULTILINE)
        val commentRegex = Regex("""#.*$""", RegexOption.MULTILINE)
        val stringRegex = Regex(""""(?:\\.|[^"\\])*"|'(?:''|[^'])*'""")
        keyRegex.findAll(code).forEach { m ->
            val keyRange = m.groups[2]!!.range
            addStyle(SpanStyle(color = palette.property, fontWeight = FontWeight.Medium), keyRange.first, keyRange.last + 1)
        }
        stringRegex.findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.string), m.range.first, m.range.last + 1)
        }
        commentRegex.findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.comment, fontStyle = FontStyle.Italic), m.range.first, m.range.last + 1)
        }
    }

    private fun highlightXml(code: String, palette: Palette): AnnotatedString = buildAnnotatedString {
        append(code)
        val tagRegex = Regex("""</?([A-Za-z][\w:-]*)""")
        val attrRegex = Regex("""\s([A-Za-z_:][\w:.-]*)(?==)""")
        val strRegex = Regex(""""[^"]*"|'[^']*'""")
        val commentRegex = Regex("""<!--[\s\S]*?-->""")
        tagRegex.findAll(code).forEach { m ->
            val g = m.groups[1]!!
            addStyle(SpanStyle(color = palette.keyword, fontWeight = FontWeight.Medium), g.range.first, g.range.last + 1)
        }
        attrRegex.findAll(code).forEach { m ->
            val g = m.groups[1]!!
            addStyle(SpanStyle(color = palette.property), g.range.first, g.range.last + 1)
        }
        strRegex.findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.string), m.range.first, m.range.last + 1)
        }
        commentRegex.findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.comment, fontStyle = FontStyle.Italic), m.range.first, m.range.last + 1)
        }
    }

    private fun highlightCss(code: String, palette: Palette): AnnotatedString = buildAnnotatedString {
        append(code)
        val propRegex = Regex("""([a-z-]+)\s*:""")
        val strRegex = Regex(""""[^"]*"|'[^']*'""")
        val numRegex = Regex("""\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|dvh|ms|s)?\b""")
        val commentRegex = Regex("""/\*[\s\S]*?\*/""")
        propRegex.findAll(code).forEach { m ->
            val g = m.groups[1]!!
            addStyle(SpanStyle(color = palette.property), g.range.first, g.range.last + 1)
        }
        numRegex.findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.number), m.range.first, m.range.last + 1)
        }
        strRegex.findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.string), m.range.first, m.range.last + 1)
        }
        commentRegex.findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.comment, fontStyle = FontStyle.Italic), m.range.first, m.range.last + 1)
        }
    }

    private fun highlightMarkdown(code: String, palette: Palette): AnnotatedString = buildAnnotatedString {
        append(code)
        Regex("""^#{1,6}\s.*$""", RegexOption.MULTILINE).findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.keyword, fontWeight = FontWeight.SemiBold), m.range.first, m.range.last + 1)
        }
        Regex("""`[^`]+`""").findAll(code).forEach { m ->
            addStyle(SpanStyle(color = palette.string), m.range.first, m.range.last + 1)
        }
    }

    private fun highlightGeneric(code: String, canonical: String, palette: Palette): AnnotatedString = buildAnnotatedString {
        append(code)
        val keywords = keywordsByLang[canonical].orEmpty()
        val caseInsensitive = canonical == "sql"
        val hashComment = canonical in setOf("python", "bash")
        val dashComment = canonical == "sql"

        val tokenPattern = buildString {
            append("""("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`)""") // 1: string
            append("|")
            append(
                when {
                    hashComment -> """(#[^\n]*)"""
                    dashComment -> """(--[^\n]*|/\*[\s\S]*?\*/)"""
                    else -> """(//[^\n]*|/\*[\s\S]*?\*/)"""
                },
            ) // 2: comment
            append("|")
            append("""(\b\d+(?:\.\d+)?\b)""") // 3: number
            append("|")
            append("""(\b[A-Za-z_]\w*\b)""") // 4: identifier/keyword
        }

        val regex = Regex(tokenPattern)
        regex.findAll(code).forEach { match ->
            val start = match.range.first
            val end = match.range.last + 1
            when {
                match.groups[1] != null -> {
                    val isJsonKey = canonical == "json" && code.drop(end).trimStart().startsWith(":")
                    addStyle(
                        SpanStyle(color = if (isJsonKey) palette.property else palette.string),
                        start,
                        end,
                    )
                }
                match.groups[2] != null ->
                    addStyle(SpanStyle(color = palette.comment, fontStyle = FontStyle.Italic), start, end)
                match.groups[3] != null ->
                    addStyle(SpanStyle(color = palette.number), start, end)
                match.groups[4] != null -> {
                    val word = match.value
                    val hit = if (caseInsensitive) word.uppercase() in keywords else word in keywords
                    if (hit) {
                        addStyle(SpanStyle(color = palette.keyword, fontWeight = FontWeight.Medium), start, end)
                    }
                }
            }
        }
    }
}
