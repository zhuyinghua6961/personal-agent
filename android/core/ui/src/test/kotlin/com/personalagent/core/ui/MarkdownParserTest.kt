package com.personalagent.core.ui

import com.personalagent.core.model.WebSource
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownParserTest {
    @Test
    fun parsesHeadingsTablesCodeBlocksAndLists() {
        val md = """
            # 标题一

            这是一段 **加粗** 和 `inline` 以及 [来源](https://example.com#snapshot-s1)。

            | 指标 | 数值 |
            | --- | --- |
            | 收入 | 100 |

            ```kotlin
            val x = 1
            ```

            ```go
            func main() { return }
            ```

            - 第一项
            - 第二项
        """.trimIndent()

        val blocks = MarkdownParser.parse(md)
        assertTrue(blocks[0] is MarkdownBlock.Heading)
        assertTrue(blocks[1] is MarkdownBlock.Paragraph)
        val table = blocks[2] as MarkdownBlock.Table
        assertEquals(2, table.headers.size)
        assertEquals(1, table.rows.size)
        val goCode = blocks[4] as MarkdownBlock.CodeBlock
        assertEquals("go", goCode.language)
        assertTrue(SyntaxHighlighter.isSupported(goCode.language))
        val highlighted = SyntaxHighlighter.highlight(goCode.code, "go", isDark = false)
        assertTrue(highlighted.spanStyles.isNotEmpty())
        assertTrue(blocks[5] is MarkdownBlock.BulletList)
    }

    @Test
    fun matchesWebSnapshotAndDocumentLinksSafely() {
        val sources = listOf(WebSource(url = "https://example.com/a", title = "A", snapshotId = "s1"))
        assertEquals("s1", MarkdownLinks.snapshotForLink("https://example.com/a#snapshot-s1", sources)?.snapshotId)
        assertEquals("", MarkdownLinks.safeExternalUrl("javascript:alert(1)"))
        assertTrue(MarkdownLinks.isDocumentLocationLink("/?conversation=11111111-1111-4111-8111-111111111111&attachment=22222222-2222-4222-8222-222222222222"))
        assertFalse(MarkdownLinks.isDocumentLocationLink("/?conversation=not-a-uuid"))
        assertEquals("1.5 MB", fileSizeLabel(1_572_864))
    }
}
