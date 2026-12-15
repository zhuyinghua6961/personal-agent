package com.personalagent.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DeepLinkParserTest {
    private val convId = "123e4567-e89b-12d3-a456-426614174000"
    private val attId = "223e4567-e89b-12d3-a456-426614174000"

    @Test
    fun parsesCustomSchemeAndHttpsConversationLinks() {
        assertEquals(
            AppDeepLink.Conversation(convId),
            DeepLinkParser.parse("personalagent://open?conversation=$convId"),
        )
        assertEquals(
            AppDeepLink.Conversation(convId),
            DeepLinkParser.parse("https://agent.example.com/?conversation=$convId"),
        )
    }

    @Test
    fun parsesDocumentDeepLinksWithCellTargeting() {
        val parsed = DeepLinkParser.parse(
            "personalagent://open?conversation=$convId&attachment=$attId&source=l8-8&cell=C12",
        )
        assertEquals(
            AppDeepLink.DocumentTarget(
                DocumentLocation(conversationId = convId, attachmentId = attId, sourceId = "l8-8", cell = "C12"),
            ),
            parsed,
        )
    }

    @Test
    fun ignoresInvalidOrEmptyLinks() {
        assertNull(DeepLinkParser.parse(null))
        assertNull(DeepLinkParser.parse(""))
        assertNull(DeepLinkParser.parse("personalagent://open?conversation=not-a-uuid"))
    }
}
