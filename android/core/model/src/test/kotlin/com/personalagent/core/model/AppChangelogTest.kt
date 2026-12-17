package com.personalagent.core.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppChangelogTest {
    @Test
    fun parsesAndValidatesWellFormedChangelog() {
        val raw = """
            {
              "releases": [
                {
                  "versionName": "0.1.1",
                  "versionCode": 2,
                  "date": "2026-12-18",
                  "title": "交互优化",
                  "changes": [
                    { "type": "added", "text": "新增设置页与更新日志。" },
                    { "type": "fixed", "text": "修复流式滚动问题。" }
                  ]
                },
                {
                  "versionName": "0.1.0",
                  "versionCode": 1,
                  "date": "2026-12-17",
                  "changes": [
                    { "type": "added", "text": "首个原生版本。" }
                  ]
                }
              ]
            }
        """.trimIndent()

        val parsed = AppChangelogParser.parse(raw)
        assertEquals(2, parsed.releases.size)
        assertTrue(AppChangelogParser.validate(parsed).isEmpty())
        assertTrue(AppChangelogParser.hasRelease(parsed, "0.1.1", 2))
        assertFalse(AppChangelogParser.hasRelease(parsed, "0.1.1", 3))
        assertEquals(2, AppChangelogParser.resolveInstalledReleaseCode(parsed.releases, "0.1.1", 2))
        assertEquals(1, AppChangelogParser.resolveInstalledReleaseCode(parsed.releases, "0.1.0-dev", 1))
        assertEquals(1, AppChangelogParser.resolveInstalledReleaseCode(parsed.releases, "0.1.0-dev", 99))
    }

    @Test
    fun validationRejectsBrokenOrderingDatesAndItemTypes() {
        val invalid = AppChangelog(
            releases = listOf(
                AppChangelogRelease(
                    versionName = "0.1.0",
                    versionCode = 1,
                    date = "2026/12/17",
                    changes = listOf(AppChangelogItem(type = "unknown", text = "")),
                ),
                AppChangelogRelease(
                    versionName = "0.1.0",
                    versionCode = 2,
                    date = "2026-12-18",
                    changes = emptyList(),
                ),
            ),
        )

        val errors = AppChangelogParser.validate(invalid)
        assertTrue(errors.any { it.contains("date") })
        assertTrue(errors.any { it.contains("type") })
        assertTrue(errors.any { it.contains("text") })
        assertTrue(errors.any { it.contains("重复") })
        assertTrue(errors.any { it.contains("降序") })
        assertTrue(errors.any { it.contains("changes") })
    }
}
