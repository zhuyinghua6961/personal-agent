package com.personalagent.android

import com.personalagent.core.model.AppChangelogParser
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class AppChangelogAssetTest {
    @Test
    fun bundledChangelogAssetIsValidAndCoversReleaseVersion() {
        val candidates = listOf(
            File("src/main/assets/changelog.json"),
            File("app/src/main/assets/changelog.json"),
        )
        val file = candidates.firstOrNull { it.isFile }
            ?: error("Could not locate changelog.json from working dir ${File(".").absolutePath}")

        val changelog = AppChangelogParser.parse(file.readText(Charsets.UTF_8))
        val errors = AppChangelogParser.validate(changelog)
        assertTrue("changelog.json validation failed: $errors", errors.isEmpty())

        if (!BuildConfig.VERSION_NAME.endsWith("-dev")) {
            assertTrue(
                "Release build ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) must be listed in changelog.json",
                AppChangelogParser.hasRelease(changelog, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE),
            )
        }
    }
}
