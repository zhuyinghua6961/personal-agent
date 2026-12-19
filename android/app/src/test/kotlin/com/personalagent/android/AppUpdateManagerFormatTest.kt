package com.personalagent.android

import com.personalagent.android.update.AppUpdateManager
import com.personalagent.android.update.AppUpdatePhase
import com.personalagent.android.update.AppUpdateState
import com.personalagent.core.network.AppUpdateResponse
import org.junit.Assert.assertEquals
import org.junit.Test

class AppUpdateManagerFormatTest {
    @Test
    fun formatsByteSizesAndSettingsStatuses() {
        assertEquals("512 B", AppUpdateManager.formatByteSize(512L))
        assertEquals("2.0 KB", AppUpdateManager.formatByteSize(2048L))
        assertEquals("12.5 MB", AppUpdateManager.formatByteSize((12.5 * 1024 * 1024).toLong()))

        val base = AppUpdateResponse(updateAvailable = true, versionName = "1.4.0", versionCode = 140)
        assertEquals(
            "发现新版本 v1.4.0",
            AppUpdateManager.formatSettingsStatus(AppUpdateState(release = base, phase = AppUpdatePhase.IDLE)),
        )
        assertEquals(
            "正在下载 v1.4.0 · 50%",
            AppUpdateManager.formatSettingsStatus(
                AppUpdateState(release = base, phase = AppUpdatePhase.DOWNLOADING, downloadedBytes = 50, totalBytes = 100),
            ),
        )
        assertEquals(
            "v1.4.0 已暂停 · 25%",
            AppUpdateManager.formatSettingsStatus(
                AppUpdateState(release = base, phase = AppUpdatePhase.PAUSED, downloadedBytes = 25, totalBytes = 100),
            ),
        )
        assertEquals(
            "v1.4.0 下载完成，点击安装",
            AppUpdateManager.formatSettingsStatus(AppUpdateState(release = base, phase = AppUpdatePhase.READY_TO_INSTALL)),
        )
        assertEquals(
            "v1.4.0 待授权安装权限",
            AppUpdateManager.formatSettingsStatus(AppUpdateState(release = base, phase = AppUpdatePhase.PERMISSION_REQUIRED)),
        )
    }
}
