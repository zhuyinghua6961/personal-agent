package com.personalagent.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DocumentLocationParserTest {
    private val convId = "123e4567-e89b-12d3-a456-426614174000"
    private val attId = "223e4567-e89b-12d3-a456-426614174000"

    @Test
    fun parsesValidRelativeAndAbsoluteDocumentLinks() {
        val parsed = DocumentLocationParser.parseUrl(
            "/?conversation=$convId&attachment=$attId&source=l12-12&cell=B5",
        )
        assertEquals(
            DocumentLocation(conversationId = convId, attachmentId = attId, sourceId = "l12-12", cell = "B5"),
            parsed,
        )

        val pageOnly = DocumentLocationParser.parseUrl(
            "https://example.com/?conversation=$convId&attachment=$attId&source=p3-3",
        )
        assertEquals(
            DocumentLocation(conversationId = convId, attachmentId = attId, sourceId = "p3-3", cell = null),
            pageOnly,
        )

        val attachmentOnly = DocumentLocationParser.parseUrl(
            "/?conversation=$convId&attachment=$attId",
        )
        assertEquals(
            DocumentLocation(conversationId = convId, attachmentId = attId, sourceId = "", cell = null),
            attachmentOnly,
        )
    }

    @Test
    fun rejectsInvalidSourceCellOrUuids() {
        // cell without source is invalid
        assertNull(DocumentLocationParser.parseUrl("/?conversation=$convId&attachment=$attId&cell=A1"))
        // bad source format
        assertNull(DocumentLocationParser.parseUrl("/?conversation=$convId&attachment=$attId&source=x1-2"))
        // bad cell format
        assertNull(DocumentLocationParser.parseUrl("/?conversation=$convId&attachment=$attId&source=l1-1&cell=a1"))
        // bad uuid
        assertNull(DocumentLocationParser.parseUrl("/?conversation=bad&attachment=$attId"))
    }
}
