package com.personalagent.feature.profile

import com.personalagent.core.model.AppChangelogRelease
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ChangelogAccordionStateTest {
    @Test
    fun defaultsToLatestReleaseByVersionCode() {
        assertNull(defaultExpandedReleaseCode(emptyList()))

        val releases = listOf(
            release("0.2.0", 3),
            release("0.3.0", 4),
            release("0.1.0", 1),
        )
        assertEquals(4, defaultExpandedReleaseCode(releases))

        val single = listOf(release("0.1.0", 1))
        assertEquals(1, defaultExpandedReleaseCode(single))
    }

    @Test
    fun accordionTogglesCollapseAndSwitchExclusively() {
        var expanded: Int? = defaultExpandedReleaseCode(
            listOf(release("0.3.0", 4), release("0.2.0", 3), release("0.1.1", 2)),
        )
        assertEquals(4, expanded)

        expanded = toggleAccordionReleaseCode(expanded, 3)
        assertEquals(3, expanded)

        expanded = toggleAccordionReleaseCode(expanded, 3)
        assertNull(expanded)

        expanded = toggleAccordionReleaseCode(expanded, 2)
        assertEquals(2, expanded)

        expanded = toggleAccordionReleaseCode(expanded, 4)
        assertEquals(4, expanded)
    }

    private fun release(versionName: String, versionCode: Int) = AppChangelogRelease(
        versionName = versionName,
        versionCode = versionCode,
        date = "2026-12-19",
    )
}
