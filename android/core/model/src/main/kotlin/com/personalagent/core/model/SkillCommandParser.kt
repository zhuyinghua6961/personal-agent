package com.personalagent.core.model

const val SKILL_COMMAND_PREFIX = "/skills"

data class SkillCommandMatch(
    val skill: Skill?,
    val ambiguous: Boolean,
    val request: String,
)

fun skillAliases(skill: Skill): List<String> = buildList {
    add(skill.name)
    add(skill.id)
    if (skill.id == "generate-file") add("生成文件")
}

private val SKILL_COMMAND_REGEX = Regex("^\\s*/skills(?:\\s+|$)")

fun readSkillCommand(prompt: String, skills: List<Skill>): SkillCommandMatch? {
    val command = SKILL_COMMAND_REGEX.find(prompt) ?: return null
    val args = prompt.substring(command.range.last + 1)
    val matches = skills.flatMap { skill ->
        skillAliases(skill)
            .filter { alias ->
                args.length >= alias.length &&
                    args.substring(0, alias.length).equals(alias, ignoreCase = true) &&
                    (args.length == alias.length || args[alias.length].isWhitespace())
            }
            .map { alias -> skill to alias.length }
    }
    val longest = matches.maxOfOrNull { it.second } ?: 0
    val candidates = matches.filter { it.second == longest }
    val primary = candidates.firstOrNull()?.first
    val unique = primary != null && candidates.all { it.first.id == primary.id }
    val ambiguous = primary != null && candidates.any { it.first.id != primary.id }
    return SkillCommandMatch(
        skill = if (unique) primary else null,
        ambiguous = ambiguous,
        request = args.substring(longest).trimStart(),
    )
}
