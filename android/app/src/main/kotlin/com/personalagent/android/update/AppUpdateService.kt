package com.personalagent.android.update

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.personalagent.android.MainActivity
import dagger.hilt.android.AndroidEntryPoint
import javax.inject.Inject

@AndroidEntryPoint
class AppUpdateService : Service() {
    @Inject
    lateinit var updateManager: AppUpdateManager

    private val notificationManager: NotificationManager
        get() = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    private var lastNotifyAtMs: Long = 0L
    private var lastNotifyPercent: Int = -1
    private var lastNotifyPhase: AppUpdatePhase? = null

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START_OR_RESUME -> {
                val initial = updateManager.state.value
                if (initial == null) {
                    val fallback = NotificationCompat.Builder(this, CHANNEL_ID)
                        .setSmallIcon(android.R.drawable.stat_sys_download)
                        .setContentTitle("检查更新")
                        .build()
                    startForegroundCompat(fallback)
                    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
                startForegroundCompat(buildNotification(initial.copy(phase = AppUpdatePhase.DOWNLOADING)))
                updateManager.startDownloadCoroutine(
                    onStateChanged = { next -> maybeUpdateNotification(next) },
                    onFinished = { finalState -> handleFinished(finalState, startId) },
                )
            }
            ACTION_PAUSE -> {
                val paused = updateManager.pauseDownloadNow()
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
                if (paused != null) {
                    notificationManager.notify(NOTIFICATION_ID, buildNotification(paused))
                } else {
                    notificationManager.cancel(NOTIFICATION_ID)
                }
                stopSelf(startId)
            }
            ACTION_CANCEL -> {
                updateManager.cancelDownloadNow()
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                notificationManager.cancel(NOTIFICATION_ID)
                stopSelf(startId)
            }
            else -> stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        val paused = updateManager.pauseDownloadNow()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
        if (paused != null) {
            notificationManager.notify(NOTIFICATION_ID, buildNotification(paused))
        }
        stopSelf(startId)
    }

    private fun stopQuietly(startId: Int): Int {
        stopSelf(startId)
        return START_NOT_STICKY
    }

    private fun startForegroundCompat(notification: Notification) {
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
    }

    private fun maybeUpdateNotification(state: AppUpdateState) {
        val now = System.currentTimeMillis()
        val pct = state.progressPercent ?: -1
        val phaseChanged = state.phase != lastNotifyPhase
        val percentChanged = pct >= 0 && pct != lastNotifyPercent
        if (!phaseChanged && !percentChanged && now - lastNotifyAtMs < NOTIFY_THROTTLE_MS) {
            return
        }
        lastNotifyAtMs = now
        lastNotifyPercent = pct
        lastNotifyPhase = state.phase
        runCatching {
            notificationManager.notify(NOTIFICATION_ID, buildNotification(state))
        }
    }

    private fun handleFinished(finalState: AppUpdateState?, startId: Int) {
        if (finalState == null || finalState.phase == AppUpdatePhase.IDLE) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            notificationManager.cancel(NOTIFICATION_ID)
        } else {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
            runCatching {
                notificationManager.notify(NOTIFICATION_ID, buildNotification(finalState))
            }
        }
        stopSelf(startId)
    }

    private fun ensureChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "应用更新下载",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "显示 PersonalAgent 新版本的下载进度与安装提醒"
            setShowBadge(false)
        }
        notificationManager.createNotificationChannel(channel)
    }

    private fun buildNotification(state: AppUpdateState): Notification {
        val versionName = state.release.versionName.orEmpty()
        val openIntent = PendingIntent.getActivity(
            this,
            REQ_OPEN,
            Intent(this, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                putExtra(EXTRA_OPEN_UPDATE, true)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val pauseIntent = PendingIntent.getService(
            this,
            REQ_PAUSE,
            Intent(this, AppUpdateService::class.java).setAction(ACTION_PAUSE),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val resumeIntent = PendingIntent.getForegroundService(
            this,
            REQ_RESUME,
            Intent(this, AppUpdateService::class.java).setAction(ACTION_START_OR_RESUME),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val cancelIntent = PendingIntent.getService(
            this,
            REQ_CANCEL,
            Intent(this, AppUpdateService::class.java).setAction(ACTION_CANCEL),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentIntent(openIntent)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)

        when (state.phase) {
            AppUpdatePhase.DOWNLOADING -> {
                val pct = state.progressPercent
                val detail = buildProgressLine(state)
                builder
                    .setSmallIcon(android.R.drawable.stat_sys_download)
                    .setContentTitle("正在下载 PersonalAgent v$versionName")
                    .setContentText(detail)
                    .setOngoing(true)
                    .setProgress(100, pct ?: 0, pct == null)
                    .addAction(0, "暂停", pauseIntent)
                    .addAction(0, "取消", cancelIntent)
            }
            AppUpdatePhase.VERIFYING -> {
                builder
                    .setSmallIcon(android.R.drawable.stat_sys_download)
                    .setContentTitle("正在校验 PersonalAgent v$versionName")
                    .setContentText("即将准备安装…")
                    .setOngoing(true)
                    .setProgress(100, 100, true)
            }
            AppUpdatePhase.PAUSED -> {
                builder
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("PersonalAgent v$versionName 已暂停")
                    .setContentText(buildProgressLine(state))
                    .setOngoing(false)
                    .setProgress(100, state.progressPercent ?: 0, false)
                    .addAction(0, "继续下载", resumeIntent)
                    .addAction(0, "取消", cancelIntent)
            }
            AppUpdatePhase.READY_TO_INSTALL -> {
                builder
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("PersonalAgent v$versionName 下载完成")
                    .setContentText("点击安装更新")
                    .setAutoCancel(true)
                    .setOngoing(false)
                    .setProgress(0, 0, false)
            }
            AppUpdatePhase.PERMISSION_REQUIRED -> {
                builder
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("等待安装授权 · v$versionName")
                    .setContentText("点击返回 App 开启安装权限")
                    .setAutoCancel(true)
                    .setOngoing(false)
                    .setProgress(0, 0, false)
            }
            AppUpdatePhase.FAILED -> {
                builder
                    .setSmallIcon(android.R.drawable.stat_notify_error)
                    .setContentTitle("PersonalAgent v$versionName 下载失败")
                    .setContentText(state.errorMessage ?: "点击重试")
                    .setOngoing(false)
                    .setProgress(0, 0, false)
                    .addAction(0, if (state.canResume) "继续下载" else "重试", resumeIntent)
                    .addAction(0, "取消", cancelIntent)
            }
            AppUpdatePhase.IDLE -> {
                builder
                    .setSmallIcon(android.R.drawable.stat_sys_download_done)
                    .setContentTitle("发现新版本 v$versionName")
                    .setContentText("点击查看更新")
                    .setAutoCancel(true)
            }
        }
        return builder.build()
    }

    private fun buildProgressLine(state: AppUpdateState): String {
        val downloaded = AppUpdateManager.formatByteSize(state.downloadedBytes)
        val total = state.totalBytes?.takeIf { it > 0L }?.let(AppUpdateManager::formatByteSize)
        val pct = state.progressPercent
        return when {
            pct != null && total != null -> "$pct% · $downloaded / $total"
            total != null -> "$downloaded / $total"
            else -> "已下载 $downloaded"
        }
    }

    companion object {
        const val CHANNEL_ID = "app_updates"
        const val NOTIFICATION_ID = 4201
        const val EXTRA_OPEN_UPDATE = "com.personalagent.android.EXTRA_OPEN_UPDATE"

        const val ACTION_START_OR_RESUME = "com.personalagent.android.action.UPDATE_START"
        const val ACTION_PAUSE = "com.personalagent.android.action.UPDATE_PAUSE"
        const val ACTION_CANCEL = "com.personalagent.android.action.UPDATE_CANCEL"

        private const val REQ_OPEN = 100
        private const val REQ_PAUSE = 101
        private const val REQ_RESUME = 102
        private const val REQ_CANCEL = 103
        private const val NOTIFY_THROTTLE_MS = 400L
    }
}
