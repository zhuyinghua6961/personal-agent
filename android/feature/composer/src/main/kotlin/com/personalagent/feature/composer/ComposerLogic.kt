package com.personalagent.feature.composer

import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.MAX_MCP_MANUAL_CONNECTIONS
import com.personalagent.core.model.MAX_MCP_MANUAL_TOOLS
import com.personalagent.core.model.McpConnection
import com.personalagent.core.model.McpMode
import com.personalagent.core.model.McpSelection
import com.personalagent.core.model.SKILL_COMMAND_PREFIX
import com.personalagent.core.model.Skill
import com.personalagent.core.model.readSkillCommand
import com.personalagent.core.model.skillAliases
import java.util.Locale

private val SLASH_PREFIX_TRIGGERS = setOf("/", "/s", "/sk", "/ski", "/skil", "/skill")
private val TRAILING_SLASH_WORD = Regex("^\\s*/\\S*$")

fun shouldOpenSlashSkillPicker(prompt: String, skills: List<Skill>): Pair<Boolean, String> {
    val cmd = readSkillCommand(prompt, skills)
    if (cmd != null && (cmd.skill == null || cmd.request.isEmpty())) {
        return true to cmd.request
    }
    if (prompt.trimStart() in SLASH_PREFIX_TRIGGERS) {
        return true to ""
    }
    return false to ""
}

fun applySkillSelection(
    currentPrompt: String,
    selected: Skill,
    allSkills: List<Skill>,
): String {
    val hasNameCollision = allSkills.any { other ->
        other.id != selected.id &&
            skillAliases(other).any { alias -> alias.equals(selected.name, ignoreCase = true) }
    }
    val chosenToken = if (hasNameCollision) selected.id else selected.name
    val prefix = "$SKILL_COMMAND_PREFIX $chosenToken "
    val existing = readSkillCommand(currentPrompt, allSkills)
    val remainder = when {
        existing != null -> if (existing.skill != null) existing.request else ""
        else -> currentPrompt.trimStart()
    }
    val cleanRemainder = if (TRAILING_SLASH_WORD.matches(remainder)) "" else remainder
    return prefix + cleanRemainder
}

fun filterSkills(skills: List<Skill>, query: String): List<Skill> {
    val q = query.trim().lowercase(Locale.ROOT)
    if (q.isEmpty()) return skills
    return skills.filter { skill ->
        (skillAliases(skill) + skill.description).any { text ->
            text.lowercase(Locale.ROOT).contains(q)
        }
    }
}

fun resolveThinkingMode(model: ChatModel?, requestedMode: String): String {
    val modes = model?.thinking?.modes.orEmpty()
    return if (requestedMode in modes) requestedMode else "default"
}

fun resolveAvailableEfforts(model: ChatModel?, effectiveMode: String): List<String> {
    if (effectiveMode == "disabled") return emptyList()
    val efforts = model?.thinking?.efforts.orEmpty()
    return efforts.filter { effectiveMode != "enabled" || it != "none" }
}

fun resolveThinkingEffort(model: ChatModel?, effectiveMode: String, requestedEffort: String): String {
    val available = resolveAvailableEfforts(model, effectiveMode)
    return if (requestedEffort in available) requestedEffort else ""
}

fun thinkingModeLabel(mode: String): String = when (mode) {
    "default" -> "默认"
    "enabled" -> "开启"
    "disabled" -> "关闭"
    else -> mode
}

fun mcpModeLabel(mode: McpMode): String = when (mode) {
    McpMode.AUTO -> "自动匹配"
    McpMode.MANUAL -> "手动选择"
    McpMode.OFF -> "本轮关闭"
}

fun selectedMcpToolCount(
    selectedIds: List<String>,
    connections: List<McpConnection>,
): Int {
    val idSet = selectedIds.toSet()
    return connections.asSequence()
        .filter { it.id in idSet }
        .sumOf { it.tools.size }
}

fun canToggleMcpConnection(
    selectedIds: List<String>,
    target: McpConnection,
    connections: List<McpConnection>,
): Boolean {
    if (target.id in selectedIds) return true
    if (!target.enabled || !target.isConfigured) return false
    if (selectedIds.size >= MAX_MCP_MANUAL_CONNECTIONS) return false
    val nextToolCount = selectedMcpToolCount(selectedIds, connections) + target.tools.size
    return nextToolCount <= MAX_MCP_MANUAL_TOOLS
}

fun toggleMcpConnection(
    selectedIds: List<String>,
    target: McpConnection,
    connections: List<McpConnection>,
): List<String> {
    if (target.id in selectedIds) {
        return selectedIds.filterNot { it == target.id }
    }
    if (!canToggleMcpConnection(selectedIds, target, connections)) {
        return selectedIds
    }
    return selectedIds + target.id
}

fun mcpSelectionContentDescription(selection: McpSelection): String = when (selection.mode) {
    McpMode.AUTO -> "本轮 MCP · 自动匹配"
    McpMode.MANUAL -> if (selection.connectionIds.isEmpty()) {
        "本轮 MCP · 手动选择（未选连接）"
    } else {
        "本轮 MCP · 手动选择 ${selection.connectionIds.size} 个连接"
    }
    McpMode.OFF -> "本轮 MCP · 关闭"
}
