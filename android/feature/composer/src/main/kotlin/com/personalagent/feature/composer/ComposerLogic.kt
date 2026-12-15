package com.personalagent.feature.composer

import com.personalagent.core.model.ChatModel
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
