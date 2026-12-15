package com.personalagent.feature.tasks

import com.personalagent.core.model.ScheduleCalendarTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class ScheduleTimeHelperTest {
    @Test
    fun convertsLocalDateTimeToUtcIsoInZone() {
        val iso = ScheduleTimeHelper.localInputToIso("2026-04-10T08:30", "Asia/Shanghai")
        assertEquals("2026-04-10T00:30:00Z", iso)
        assertEquals("2026-04-10T08:30", ScheduleTimeHelper.formatLocalInput(iso, "Asia/Shanghai"))
    }

    @Test
    fun rejectsNonexistentDstGapLocalTime() {
        // 2026-03-08 02:30 does not exist in America/New_York (spring forward at 02:00 -> 03:00)
        assertThrows(IllegalArgumentException::class.java) {
            ScheduleTimeHelper.localInputToIso("2026-03-08T02:30", "America/New_York")
        }
    }

    @Test
    fun buildScheduleStripsDayForDailyCalendar() {
        val draft = ScheduledTaskDraft(
            type = "calendar",
            timeZone = "Asia/Shanghai",
            frequency = "daily",
            times = listOf(ScheduleCalendarTime(day = 3, time = "09:00")),
        )
        val spec = ScheduleTimeHelper.buildSchedule(draft)
        assertEquals("calendar", spec.type)
        assertEquals("daily", spec.frequency)
        assertNull(spec.times!!.first().day)
        assertEquals("09:00", spec.times!!.first().time)
    }
}
