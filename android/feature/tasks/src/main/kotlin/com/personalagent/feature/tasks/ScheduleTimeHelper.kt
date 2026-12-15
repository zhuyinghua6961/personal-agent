package com.personalagent.feature.tasks

import com.personalagent.core.model.ScheduleCalendarTime
import com.personalagent.core.model.ScheduledTask
import com.personalagent.core.model.TaskSchedule
import java.time.Instant
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class ScheduledTaskDraft(
    val name: String = "",
    val instruction: String = "",
    val modelId: String = "",
    val type: String = "calendar",
    val timeZone: String = ZoneId.systemDefault().id,
    val expression: String = "0 8 * * *",
    val runAtLocal: String = "",
    val anchorAtLocal: String = "",
    val intervalMinutes: String = "5",
    val frequency: String = "daily",
    val times: List<ScheduleCalendarTime> = listOf(ScheduleCalendarTime(day = 1, time = "08:00")),
)

object ScheduleTimeHelper {
    private val LOCAL_INPUT_FMT: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm")
    private val DISPLAY_FMT: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm")

    fun formatLocalInput(iso: String?, zoneIdStr: String): String {
        if (iso.isNullOrBlank()) return ""
        val zone = runCatching { ZoneId.of(zoneIdStr) }.getOrDefault(ZoneId.systemDefault())
        val instant = parseInstant(iso) ?: return ""
        return LOCAL_INPUT_FMT.format(instant.atZone(zone))
    }

    fun formatDisplay(iso: String?, zoneIdStr: String? = null): String {
        if (iso.isNullOrBlank()) return ""
        val zone = zoneIdStr?.let { runCatching { ZoneId.of(it) }.getOrNull() } ?: ZoneId.systemDefault()
        val instant = parseInstant(iso) ?: return iso
        return DISPLAY_FMT.format(instant.atZone(zone))
    }

    fun localInputToIso(localValue: String, zoneIdStr: String): String {
        val trimmed = localValue.trim()
        if (trimmed.isEmpty()) throw IllegalArgumentException("请选择执行时间。")
        val zone = runCatching { ZoneId.of(zoneIdStr.trim()) }
            .getOrElse { throw IllegalArgumentException("时区无效，请输入标准 IANA 时区名称（如 Asia/Shanghai）。") }
        val localDateTime = runCatching { LocalDateTime.parse(trimmed, LOCAL_INPUT_FMT) }
            .getOrElse { throw IllegalArgumentException("时间格式应为 YYYY-MM-DDTHH:mm。") }
        val rules = zone.rules
        if (rules.getValidOffsets(localDateTime).isEmpty()) {
            throw IllegalArgumentException("该时区没有这个时间，请选择其他时间。")
        }
        return localDateTime.atZone(zone).toInstant().toString()
    }

    fun draftFromTask(preferredModelId: String, task: ScheduledTask? = null): ScheduledTaskDraft {
        val spec = task?.schedule
        val zone = spec?.timeZone?.takeIf { it.isNotBlank() } ?: ZoneId.systemDefault().id
        val nowIso = Instant.now().toString()
        return ScheduledTaskDraft(
            name = task?.name.orEmpty(),
            instruction = task?.instruction.orEmpty(),
            modelId = task?.modelId?.takeIf { it.isNotBlank() } ?: preferredModelId,
            type = spec?.type?.takeIf { it.isNotBlank() } ?: "calendar",
            timeZone = zone,
            expression = spec?.expression?.takeIf { it.isNotBlank() } ?: "0 8 * * *",
            runAtLocal = formatLocalInput(spec?.runAt, zone),
            anchorAtLocal = formatLocalInput(spec?.anchorAt ?: nowIso, zone),
            intervalMinutes = ((spec?.intervalSeconds ?: 300) / 60).coerceAtLeast(5).toString(),
            frequency = spec?.frequency?.takeIf { it.isNotBlank() } ?: "daily",
            times = spec?.times?.takeIf { it.isNotEmpty() }?.map { it.copy(day = it.day ?: 1) }
                ?: listOf(ScheduleCalendarTime(day = 1, time = "08:00")),
        )
    }

    fun buildSchedule(draft: ScheduledTaskDraft): TaskSchedule {
        val zone = draft.timeZone.trim().ifBlank { ZoneId.systemDefault().id }
        return when (draft.type) {
            "cron" -> TaskSchedule(
                type = "cron",
                timeZone = zone,
                expression = draft.expression.trim(),
            )
            "calendar" -> TaskSchedule(
                type = "calendar",
                timeZone = zone,
                frequency = draft.frequency,
                times = draft.times.map { slot ->
                    if (draft.frequency == "daily") {
                        ScheduleCalendarTime(day = null, time = slot.time.trim())
                    } else {
                        ScheduleCalendarTime(day = slot.day ?: 1, time = slot.time.trim())
                    }
                },
            )
            "once" -> TaskSchedule(
                type = "once",
                timeZone = zone,
                runAt = localInputToIso(draft.runAtLocal, zone),
            )
            else -> {
                val mins = draft.intervalMinutes.trim().toIntOrNull()
                    ?: throw IllegalArgumentException("请输入有效的间隔分钟数（5 - 527040）。")
                if (mins < 5 || mins > 527040) {
                    throw IllegalArgumentException("间隔分钟数须在 5 至 527040 之间。")
                }
                TaskSchedule(
                    type = "interval",
                    timeZone = zone,
                    anchorAt = localInputToIso(draft.anchorAtLocal, zone),
                    intervalSeconds = mins * 60,
                )
            }
        }
    }

    private fun parseInstant(iso: String): Instant? = runCatching {
        Instant.parse(iso)
    }.recoverCatching {
        OffsetDateTime.parse(iso).toInstant()
    }.getOrNull()
}
