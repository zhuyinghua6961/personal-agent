package com.personalagent.core.model

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class McpModelsTest {
    private val wireJson = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    @Test
    fun testRequestSerializationHandlesNullEmptyAndValueTokensCorrectly() {
        val keepExisting = wireJson.encodeToString(
            TestMcpConnectionRequest(
                name = "订单中心",
                endpoint = "https://mcp.example.com",
                template = "",
                revision = 2L,
                token = null,
            ),
        )
        val keepObj = wireJson.parseToJsonElement(keepExisting).jsonObject
        assertEquals("订单中心", keepObj["name"]?.jsonPrimitive?.content)
        assertEquals("https://mcp.example.com", keepObj["endpoint"]?.jsonPrimitive?.content)
        assertEquals("", keepObj["template"]?.jsonPrimitive?.content)
        assertEquals("2", keepObj["revision"]?.jsonPrimitive?.content)
        assertFalse("null token must be omitted so backend preserves saved secret", keepObj.containsKey("token"))

        val clearExisting = wireJson.encodeToString(
            TestMcpConnectionRequest(
                name = "订单中心",
                endpoint = "https://mcp.example.com",
                template = "",
                revision = 2L,
                token = "",
            ),
        )
        val clearObj = wireJson.parseToJsonElement(clearExisting).jsonObject
        assertTrue("empty token must be explicitly serialized to clear saved secret", clearObj.containsKey("token"))
        assertEquals("", clearObj["token"]?.jsonPrimitive?.content)

        val replaceToken = wireJson.encodeToString(
            TestMcpConnectionRequest(
                name = "GitHub",
                endpoint = "",
                template = "github",
                revision = 1L,
                token = "github_pat_abc",
            ),
        )
        val replaceObj = wireJson.parseToJsonElement(replaceToken).jsonObject
        assertEquals("github_pat_abc", replaceObj["token"]?.jsonPrimitive?.content)
        assertEquals("", replaceObj["endpoint"]?.jsonPrimitive?.content)
        assertEquals("github", replaceObj["template"]?.jsonPrimitive?.content)
    }

    @Test
    fun saveRequestSerializationPreservesExplicitFalseBooleans() {
        val disablePayload = wireJson.encodeToString(
            SaveMcpConnectionRequest(
                revision = 3L,
                enabled = false,
            ),
        )
        val disableObj = wireJson.parseToJsonElement(disablePayload).jsonObject
        assertEquals("3", disableObj["revision"]?.jsonPrimitive?.content)
        assertEquals("false", disableObj["enabled"]?.jsonPrimitive?.content)
        assertFalse(disableObj.containsKey("automatic"))
        assertFalse(disableObj.containsKey("candidateId"))
        assertFalse(disableObj.containsKey("tools"))

        val saveAutoOffPayload = wireJson.encodeToString(
            SaveMcpConnectionRequest(
                revision = 4L,
                candidateId = "cand-1",
                tools = listOf("search_issues"),
                automatic = false,
            ),
        )
        val saveObj = wireJson.parseToJsonElement(saveAutoOffPayload).jsonObject
        assertEquals("false", saveObj["automatic"]?.jsonPrimitive?.content)
        assertEquals("cand-1", saveObj["candidateId"]?.jsonPrimitive?.content)
        assertTrue(saveObj.containsKey("tools"))
        assertFalse(saveObj.containsKey("enabled"))
    }

    @Test
    fun pruneMcpSelectionDropsDisabledDeletedAndUnnamedConnections() {
        val items = listOf(
            McpConnection(id = "c1", name = "GitHub", enabled = true),
            McpConnection(id = "c2", name = "停用服务", enabled = false),
            McpConnection(id = "c3", name = "", enabled = true),
        )
        val pruned = pruneMcpSelection(
            selection = McpSelection(mode = McpMode.MANUAL, connectionIds = listOf("c1", "c2", "c3", "missing")),
            items = items,
        )
        assertEquals(McpMode.MANUAL, pruned.mode)
        assertEquals(listOf("c1"), pruned.connectionIds)
    }

    @Test
    fun mcpErrorMessageCoversAllDocumentedCodesAndFallback() {
        val knownCodes = listOf(
            "MCP_AUTH_FAILED",
            "MCP_PERMISSION_DENIED",
            "MCP_RATE_LIMITED",
            "MCP_TIMEOUT",
            "MCP_TOOL_FAILED",
            "MCP_TOOL_CHANGED",
            "MCP_CONNECTION_CHANGED",
            "MCP_CONNECTION_REQUIRED",
            "MCP_SOURCE_REQUIRED",
            "MCP_CONNECTION_FAILED",
            "MCP_PROTOCOL_ERROR",
            "MCP_RESULT_LIMIT",
            "MCP_CONTEXT_LIMIT",
            "MCP_SKILL_UNSUPPORTED",
            "MCP_INVALID_ARGUMENTS",
        )
        for (code in knownCodes) {
            val message = mcpErrorMessage(code)
            assertTrue("Expected specific message for $code", message.isNotBlank() && message != "MCP 工具暂不可用。")
        }
        assertEquals("MCP 工具暂不可用。", mcpErrorMessage("MCP_UNKNOWN"))
    }
}
