package com.personalagent.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

const val MAX_MCP_SELECTED_TOOLS = 12
const val MAX_MCP_MANUAL_CONNECTIONS = 3
const val MAX_MCP_MANUAL_TOOLS = 12

@Serializable
data class McpTool(
    val name: String,
    val title: String = "",
    val description: String? = null,
)

@Serializable
data class McpConnection(
    val id: String,
    val revision: Long = 0L,
    val name: String = "",
    val endpoint: String = "",
    val template: String? = null,
    val enabled: Boolean = false,
    val automatic: Boolean = false,
    val hasToken: Boolean = false,
    val tools: List<McpTool> = emptyList(),
    val testedAt: String? = null,
    val testError: String? = null,
) {
    val isConfigured: Boolean get() = name.isNotBlank()
    val isTemplate: Boolean get() = !template.isNullOrBlank()
}

@Serializable
data class McpSettings(
    val available: Boolean = false,
    val github: Boolean = false,
    val items: List<McpConnection> = emptyList(),
)

@Serializable
data class CreateMcpConnectionResponse(
    val id: String,
    val revision: Long,
)

/**
 * NOTE: NetworkModule configures Json with encodeDefaults = false and explicitNulls = false.
 * - `name`, `endpoint`, `template`, `revision` have no default values so they are always serialized.
 * - `token` defaults to null:
 *   - null  -> omitted (backend preserves existing saved token)
 *   - ""    -> serialized as `"token":""` (backend explicitly clears saved token)
 *   - other -> serialized as `"token":"..."` (backend sets/replaces token)
 */
@Serializable
data class TestMcpConnectionRequest(
    val name: String,
    val endpoint: String,
    val template: String,
    val revision: Long,
    val token: String? = null,
)

@Serializable
data class TestMcpConnectionResponse(
    val candidateId: String,
    val tools: List<McpTool> = emptyList(),
)

/**
 * NOTE: `automatic` and `enabled` are nullable with default null so `false` is always serialized
 * even when Json uses encodeDefaults = false.
 */
@Serializable
data class SaveMcpConnectionRequest(
    val revision: Long,
    val candidateId: String? = null,
    val tools: List<String>? = null,
    val automatic: Boolean? = null,
    val enabled: Boolean? = null,
)

@Serializable
data class DeleteMcpConnectionResponse(
    val deleted: Boolean = true,
)

enum class McpMode(val wireName: String) {
    AUTO("auto"),
    MANUAL("manual"),
    OFF("off"),
}

data class McpSelection(
    val mode: McpMode = McpMode.AUTO,
    val connectionIds: List<String> = emptyList(),
)

@Serializable
data class McpConfirmationReply(
    val turnId: String,
    val decision: String,
)

@Serializable
data class McpStepActivity(
    val connectionId: String? = null,
    val name: String? = null,
    val tool: String? = null,
    val mode: String? = null,
    val confirmation: String? = null,
    val retryAt: String? = null,
    val resultCount: Int? = null,
)

@Serializable
data class McpConfirmationCall(
    val name: String = "",
    val tool: String = "",
    val target: String = "",
    val arguments: JsonObject = JsonObject(emptyMap()),
)

@Serializable
data class McpConfirmationResponse(
    val calls: List<McpConfirmationCall> = emptyList(),
    val allowConversation: Boolean = false,
)

fun mcpErrorMessage(code: String): String = when (code) {
    "MCP_AUTH_FAILED" -> "授权已失效，请更新凭证。"
    "MCP_PERMISSION_DENIED" -> "当前凭证无权访问该资源。"
    "MCP_RATE_LIMITED" -> "请求过于频繁，请稍后重试。"
    "MCP_TIMEOUT" -> "服务响应超时。"
    "MCP_TOOL_FAILED" -> "工具执行失败。"
    "MCP_TOOL_CHANGED" -> "工具已变更，请重新测试连接。"
    "MCP_CONNECTION_CHANGED" -> "连接已更新，请重新选择。"
    "MCP_CONNECTION_REQUIRED" -> "请配置或手动选择对应的 MCP 连接。"
    "MCP_SOURCE_REQUIRED" -> "请手动选择要查询的 MCP 数据源。"
    "MCP_CONNECTION_FAILED" -> "无法连接 MCP 服务。"
    "MCP_PROTOCOL_ERROR" -> "服务未返回可用的 MCP 响应。"
    "MCP_RESULT_LIMIT" -> "工具结果超出大小限制。"
    "MCP_CONTEXT_LIMIT" -> "回答上下文不足，此工具结果未使用。"
    "MCP_SKILL_UNSUPPORTED" -> "请新开一轮普通对话使用 MCP 工具。"
    "MCP_INVALID_ARGUMENTS" -> "工具参数不完整或不符合要求。"
    else -> "MCP 工具暂不可用。"
}

fun pruneMcpSelection(
    selection: McpSelection,
    items: List<McpConnection>,
): McpSelection {
    val enabledIds = items.asSequence()
        .filter { it.enabled && it.isConfigured }
        .map { it.id }
        .toSet()
    val filtered = selection.connectionIds.filter { it in enabledIds }
    return if (filtered.size == selection.connectionIds.size) {
        selection
    } else {
        selection.copy(connectionIds = filtered)
    }
}
