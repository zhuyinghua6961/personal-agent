package com.personalagent.feature.sharing

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SafeHtmlParserTest {
    @Test
    fun parsesSanitizedHtmlBlocksAndDecodesEntities() {
        val html = """
            <h2>汇总 &amp; 结论</h2>
            <p>第一行<br/>第二行 &lt;tag&gt;</p>
            <ul><li>项目 A</li><li>项目 B</li></ul>
            <pre><code>val x = 1 &lt; 2</code></pre>
            <table><thead><tr><th>列 1</th><th>列 2</th></tr></thead><tbody><tr><td>10</td><td>20</td></tr></tbody></table>
            <hr/>
        """.trimIndent()

        val blocks = SafeHtmlParser.parse(html)
        assertEquals(6, blocks.size)
        assertEquals(SafeHtmlBlock.Heading(2, "汇总 & 结论"), blocks[0])
        assertEquals(SafeHtmlBlock.Paragraph("第一行\n第二行 <tag>"), blocks[1])
        assertEquals(SafeHtmlBlock.ListBlock(false, listOf("项目 A", "项目 B")), blocks[2])
        assertEquals(SafeHtmlBlock.CodeBlock("val x = 1 < 2"), blocks[3])
        val table = blocks[4] as SafeHtmlBlock.Table
        assertEquals(listOf("列 1", "列 2"), table.headers)
        assertEquals(listOf(listOf("10", "20")), table.rows)
        assertTrue(blocks[5] is SafeHtmlBlock.Rule)
    }
}
