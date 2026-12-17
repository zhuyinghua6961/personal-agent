package com.personalagent.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

@Serializable
data class AppChangelog(
    val releases: List<AppChangelogRelease> = emptyList(),
)

@Serializable
data class AppChangelogRelease(
    val versionName: String,
    val versionCode: Int,
    val date: String,
    val title: String = "",
    val summary: String = "",
    val changes: List<AppChangelogItem> = emptyList(),
)

@Serializable
data class AppChangelogItem(
    val type: String,
    val text: String,
)

object AppChangelogParser {
    private val json = Json { ignoreUnknownKeys = true }
    private val isoDatePattern = Regex("^\\d{4}-\\d{2}-\\d{2}$")
    val validItemTypes: Set<String> = setOf("added", "improved", "fixed")

    fun parse(rawJson: String): AppChangelog = json.decodeFromString(AppChangelog.serializer(), rawJson)

    fun validate(changelog: AppChangelog): List<String> {
        val errors = mutableListOf<String>()
        if (changelog.releases.isEmpty()) {
            errors += "更新日志至少需要包含 1 条版本记录。"
            return errors
        }
        val seenNames = mutableSetOf<String>()
        var previousCode = Int.MAX_VALUE
        changelog.releases.forEachIndexed { index, release ->
            val label = "releases[$index](${release.versionName})"
            if (release.versionName.isBlank()) {
                errors += "$label: versionName 不能为空。"
            } else if (!seenNames.add(release.versionName.trim())) {
                errors += "$label: versionName 重复。"
            }
            if (release.versionCode <= 0) {
                errors += "$label: versionCode 必须大于 0。"
            } else if (release.versionCode >= previousCode) {
                errors += "$label: versionCode 必须按降序排列且不可重复。"
            } else {
                previousCode = release.versionCode
            }
            if (!isoDatePattern.matches(release.date.trim())) {
                errors += "$label: date 必须为 YYYY-MM-DD 格式。"
            }
            if (release.changes.isEmpty()) {
                errors += "$label: changes 至少包含 1 条更新说明。"
            }
            release.changes.forEachIndexed { itemIndex, item ->
                if (item.type !in validItemTypes) {
                    errors += "$label.changes[$itemIndex]: 不支持的 type=${item.type}（允许值: $validItemTypes）。"
                }
                if (item.text.isBlank()) {
                    errors += "$label.changes[$itemIndex]: text 不能为空。"
                }
            }
        }
        return errors
    }

    fun hasRelease(changelog: AppChangelog, versionName: String, versionCode: Int): Boolean {
        val targetName = versionName.trim()
        return changelog.releases.any {
            it.versionName.trim() == targetName && it.versionCode == versionCode
        }
    }

    fun resolveInstalledReleaseCode(
        releases: List<AppChangelogRelease>,
        currentVersionName: String,
        currentVersionCode: Int,
    ): Int? {
        releases.firstOrNull { it.versionCode == currentVersionCode }?.let { return it.versionCode }
        val normalized = currentVersionName.trim().removeSuffix("-dev")
        return releases.firstOrNull { it.versionName.trim() == normalized }?.versionCode
    }
}
