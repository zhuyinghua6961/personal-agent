package com.personalagent.feature.documents

import org.junit.Assert.assertEquals
import org.junit.Test

class FileReaderHelpersTest {
    @Test
    fun excelColumnLabelFormatsSingleAndMultiLetterColumns() {
        assertEquals("A", excelColumnLabel(1))
        assertEquals("Z", excelColumnLabel(26))
        assertEquals("AA", excelColumnLabel(27))
        assertEquals("AB", excelColumnLabel(28))
        assertEquals("AZ", excelColumnLabel(52))
        assertEquals("BA", excelColumnLabel(53))
    }
}
