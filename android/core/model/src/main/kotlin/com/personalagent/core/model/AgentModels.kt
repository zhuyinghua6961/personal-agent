package com.personalagent.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

@Serializable
data class AgentFileSource(
    val sessionId: String? = null,
    val activityId: String? = null,
    val messageId: String? = null,
    val callId: String = "",
    val format: String = "",
)

data class AgentThreadTarget(
    val sessionId: String,
    val activityId: String? = null,
)

@Serializable
data class AgentInstruction(
    val id: String,
    val content: String = "",
    val at: String = "",
)

@Serializable
data class TurnStepAgent(
    val sessionId: String = "",
    val taskId: String = "",
    val name: String = "",
    val goal: String = "",
    val status: String = "",
    val version: Int = 0,
)

@Serializable
data class AgentSessionSummary(
    val sessionId: String,
    val name: String = "",
    val taskId: String = "",
    val turnId: String = "",
    val status: String = "",
    val version: Int = 0,
    val goal: String = "",
)

@Serializable
data class AgentListPage(
    val items: List<AgentSessionSummary> = emptyList(),
    val active: List<AgentSessionSummary> = emptyList(),
    val nextCursor: String? = null,
    val lastEventId: String = "0",
)

@Serializable
data class AgentReportSource(
    val callId: String = "",
    val title: String = "",
)

@Serializable
data class AgentReportDetails(
    val issues: List<String>? = null,
    val unresolved: List<String>? = null,
    val sources: List<AgentReportSource>? = null,
)

@Serializable
data class AgentArtifact(
    val id: String,
    val name: String,
    val format: String = "",
)

@Serializable
data class AgentActivity(
    val id: String,
    val kind: String,
    val at: String = "",
    val taskId: String = "",
    val version: Int = 0,
    val sessionId: String = "",
    val name: String = "",
    val turnId: String = "",
    val attemptId: String? = null,
    val modelId: String? = null,
    val source: String? = null,
    val durationMs: Long? = null,
    val reportDetails: AgentReportDetails? = null,
    val artifact: AgentArtifact? = null,
    val status: String = "",
    val goal: String? = null,
    val report: JsonElement? = null,
    val errorCode: String? = null,
    val summary: String? = null,
    val tool: String? = null,
    val callId: String? = null,
)

@Serializable
data class AgentActivityPage(
    val items: List<AgentActivity> = emptyList(),
    val session: AgentSessionSummary,
    val nextCursor: String? = null,
    val lastEventId: String = "0",
)

/**
 * NOTE: NetworkModule configures Json with encodeDefaults = false.
 * Both fields omit defaults so they are always serialized.
 */
@Serializable
data class SubmitAgentInstructionRequest(
    val operationId: String,
    val content: String,
)

@Serializable
data class SubmitAgentInstructionResponse(
    val instructionId: String = "",
    val at: String = "",
)

@Serializable
data class AgentMcpConfirmationCall(
    val id: String,
    val agent: String = "",
    val sessionId: String? = null,
    val source: String = "",
    val tool: String = "",
    val target: String = "",
    val arguments: JsonElement = JsonObject(emptyMap()),
)

@Serializable
data class AgentMcpConfirmationsResponse(
    val calls: List<AgentMcpConfirmationCall> = emptyList(),
    val allowConversation: Boolean = false,
)

@Serializable
data class AgentMcpConfirmationDecisionRequest(
    val decision: String,
)

@Serializable
data class AgentMcpConfirmationDecisionResponse(
    val id: String = "",
    val decision: String = "",
)

val AGENT_STATUS_LABELS: Map<String, String> = mapOf(
    "queued" to "排队中",
    "running" to "进行中",
    "waiting_confirmation" to "等待确认",
    "stopping" to "正在停止",
    "completed" to "已完成",
    "failed" to "失败",
    "interrupted" to "已中断",
)

val AGENT_ACTION_LABELS: Map<String, String> = mapOf(
    "create" to "收到任务",
    "wake" to "唤醒后收到任务",
    "update" to "收到新版本",
    "started" to "开始执行",
    "tool.confirmation" to "等待工具调用确认",
    "tool.started" to "正在调用工具",
    "tool.completed" to "工具返回结果",
    "skill.started" to "正在运行技能",
    "skill.completed" to "技能已返回结果",
    "skill.review_requested" to "请求在主对话确认",
    "skill.published" to "文件已发布",
    "model.started" to "正在决定下一步",
    "model.completed" to "模型已返回决策",
    "report.adopted" to "主回答已采纳",
    "report.started" to "正在撰写报告",
    "reasoning" to "思考",
    "completed" to "提交报告",
    "hint" to "收到补充提示",
    "retry" to "排队重试",
    "interrupt" to "收到中断指令",
    "failed" to "执行失败",
    "interrupted" to "已中断",
    "queued" to "重新排队",
    "superseded" to "任务已替换",
    "attempt.resume_pending" to "等待接续执行",
    "attempt.resumed" to "已接续执行",
    "attempt.interrupted" to "本次尝试已中断",
    "attempt.superseded" to "旧版本尝试已结束",
)

private val ACTIVE_AGENT_STEP_KINDS = setOf(
    "model.started",
    "tool.started",
    "skill.started",
    "report.started",
    "tool.confirmation",
)

fun agentStatusLabel(status: String): String = AGENT_STATUS_LABELS[status] ?: "状态更新"

fun agentActionLabel(kind: String): String = AGENT_ACTION_LABELS[kind] ?: "任务进度"

fun agentErrorMessage(code: String?): String {
    if (code.isNullOrBlank()) return ""
    return when (code) {
        "AGENT_INTERRUPTED" -> "任务已中断"
        "AGENT_SUMMARIZING" -> "主回答开始汇总，未完成子任务已结束"
        "AGENT_CAPACITY" -> "同时运行的子 Agent 数量已达上限"
        "AGENT_TASK_CONFLICT" -> "任务状态或版本已变更"
        "AGENT_NOT_FOUND" -> "找不到对应的子 Agent 任务"
        "AGENT_INPUT_CLOSED" -> "当前轮次已停止接收补充指令"
        "AGENT_MODEL_OUTPUT_INVALID" -> "模型输出格式无效，未能解析下一步动作"
        "AGENT_REPORT_INVALID" -> "子 Agent 报告未通过格式或来源验收"
        "AGENT_CALL_OUTCOME_UNKNOWN" -> "调用结果未确认"
        "AGENT_ANSWER_OUTCOME_UNKNOWN" -> "最终回答生成中断"
        "BUILTIN_WEB_NOT_ALLOWED" -> "已按指令停止联网检索"
        "BUILTIN_WEB_NO_RESULTS" -> "未检索到相关网页结果"
        "BUILTIN_WEB_SOURCE_UNAVAILABLE" -> "目标网页来源不可用"
        "BUILTIN_EMPTY_PAGE" -> "网页正文为空"
        "BUILTIN_TIMEOUT" -> "内置工具调用超时"
        "BUILTIN_KEY_REQUIRED" -> "平台尚未配置联网检索密钥"
        "VISION_IMAGE_UNAVAILABLE" -> "当前任务无法读取该附件图片"
        "VISION_RESULT_UNAVAILABLE" -> "未能获取图片理解结果"
        "MCP_CONFIRMATION_SKIPPED" -> "已跳过本次 MCP 工具调用"
        "MCP_CONFIRMATION_EXPIRED" -> "MCP 工具调用确认已超时"
        "MCP_CONFIRMATION_STALE" -> "MCP 工具调用确认已失效"
        "MCP_NETWORK_NOT_ALLOWED" -> "已按指令停止联网，未调用外部 MCP"
        "MCP_CONNECTION_CHANGED" -> "MCP 连接配置已变更"
        "SKILL_EVIDENCE_CHANGED" -> "对话资料已变更，需基于最新资料重新执行"
        "TURN_CANCELLED" -> "本轮已取消"
        else -> if (code.startsWith("MCP_")) mcpErrorMessage(code) else "执行异常（$code）"
    }
}

/**
 * Identifies `report.adopted` entries whose report/details duplicate the immediately
 * preceding `completed` activity for the same attempt (in chronological ascending order).
 */
fun duplicateAdoptedReportIds(orderedAscending: List<AgentActivity>): Set<String> {
    if (orderedAscending.size < 2) return emptySet()
    val ids = mutableSetOf<String>()
    for (i in 1 until orderedAscending.size) {
        val current = orderedAscending[i]
        val previous = orderedAscending[i - 1]
        if (
            current.kind == "report.adopted" &&
            previous.kind == "completed" &&
            !current.attemptId.isNullOrBlank() &&
            current.attemptId == previous.attemptId &&
            previous.report != null
        ) {
            ids.add(current.id)
        }
    }
    return ids
}

/**
 * Mirrors Web `latestAgentProgress`: expects descending input from the API and keeps
 * only the newest `reasoning` entry per `callId`.
 */
fun latestAgentProgress(items: List<AgentActivity>): List<AgentActivity> {
    val seenReasoningCalls = mutableSetOf<String>()
    return items.filter { item ->
        val callId = item.callId
        if (item.kind != "reasoning" || callId.isNullOrBlank()) {
            true
        } else {
            seenReasoningCalls.add(callId)
        }
    }
}

/**
 * Mirrors Web `activeAgentStep`: expects descending input from the API and returns the
 * currently executing step when the session is running or awaiting confirmation.
 */
fun activeAgentStep(items: List<AgentActivity>): AgentActivity? {
    val newest = items.firstOrNull() ?: return null
    if (newest.status != "running" && newest.status != "waiting_confirmation") return null
    val latestStep = items.firstOrNull { it.kind != "hint" && it.kind != "reasoning" } ?: return null
    return latestStep.takeIf { it.kind in ACTIVE_AGENT_STEP_KINDS }
}

/**
 * Merges active sessions ahead of paged sessions without duplicating `sessionId`.
 */
fun mergeAgentSessions(
    active: List<AgentSessionSummary>,
    items: List<AgentSessionSummary>,
): List<AgentSessionSummary> {
    if (active.isEmpty()) return items
    val activeIds = active.mapTo(mutableSetOf()) { it.sessionId }
    return active + items.filterNot { it.sessionId in activeIds }
}

/**
 * Computes a monotonically increasing revision for a single subagent thread without
 * losing concurrent updates across sibling sessions.
 */
fun agentThreadRevision(
    sessionId: String,
    globalRevision: Int,
    sessionRevisions: Map<String, Int>,
): Int = globalRevision + (sessionRevisions[sessionId] ?: 0)

/**
 * Returns true when the subagent MCP confirmation UI should auto-expand/open for newly
 * arrived pending calls that have not already been presented to the user.
 */
fun shouldAutoOpenAgentConfirmations(
    pendingCallIds: Collection<String>,
    autoOpenedCallIds: Set<String>,
    autoOpen: Boolean,
): Boolean = autoOpen && pendingCallIds.any { it !in autoOpenedCallIds }

private val AGENT_CONFIRMATION_AFFECTING_ACTIVITIES = setOf(
    "tool.confirmation",
    "tool.started",
    "update",
    "superseded",
    "interrupt",
    "interrupted",
    "failed",
    "completed",
    "attempt.failed",
    "attempt.interrupted",
    "attempt.superseded",
)

/**
 * Backend emits `turn.agent` (not `turn.agent.confirmation`) when a child subagent requests
 * MCP confirmation (`tool.confirmation` / `waiting_confirmation`) or exits that state via
 * update/interruption/termination. Returns true when a `turn.agent` event should trigger a
 * confirmation list refresh.
 */
fun shouldRefreshAgentConfirmations(
    activity: String,
    agentStatus: String?,
): Boolean {
    if (agentStatus == "waiting_confirmation") return true
    return activity.isBlank() || activity in AGENT_CONFIRMATION_AFFECTING_ACTIVITIES
}
