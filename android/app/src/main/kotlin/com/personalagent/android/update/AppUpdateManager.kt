package com.personalagent.android.update

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import com.personalagent.core.model.AppConfig
import com.personalagent.core.network.ANDROID_DOWNLOAD_PATH
import com.personalagent.core.network.ApkDownloadEvent
import com.personalagent.core.network.ApkDownloadOutcome
import com.personalagent.core.network.ApkDownloadTarget
import com.personalagent.core.network.AppUpdateResponse
import com.personalagent.core.network.ResumableApkDownloader
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.io.File
import java.util.Locale
import javax.inject.Inject
import javax.inject.Singleton

enum class AppUpdatePhase {
    IDLE,
    DOWNLOADING,
    PAUSED,
    VERIFYING,
    READY_TO_INSTALL,
    PERMISSION_REQUIRED,
    FAILED,
}

data class AppUpdateState(
    val release: AppUpdateResponse,
    val phase: AppUpdatePhase = AppUpdatePhase.IDLE,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long? = null,
    val apkFilePath: String? = null,
    val errorMessage: String? = null,
    val canResume: Boolean = false,
    val dialogVisible: Boolean = false,
    val awaitingInstallPermission: Boolean = false,
    val runningInBackground: Boolean = false,
) {
    val progressFraction: Float?
        get() {
            val total = totalBytes ?: return null
            if (total <= 0L) return null
            return (downloadedBytes.toDouble() / total.toDouble()).toFloat().coerceIn(0f, 1f)
        }

    val progressPercent: Int?
        get() = progressFraction?.let { (it * 100f).toInt().coerceIn(0, 100) }
}

sealed interface InstallTriggerResult {
    data object Launched : InstallTriggerResult
    data object PermissionRequired : InstallTriggerResult
    data class Failed(val message: String) : InstallTriggerResult
}

@Singleton
class AppUpdateManager @Inject constructor(
    @ApplicationContext private val context: Context,
    private val appConfig: AppConfig,
    private val downloader: ResumableApkDownloader,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val updatesDir: File get() = File(context.cacheDir, "updates")

    private val _state = MutableStateFlow<AppUpdateState?>(null)
    val state: StateFlow<AppUpdateState?> = _state.asStateFlow()

    private val _events = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val events: SharedFlow<String> = _events.asSharedFlow()

    @Volatile
    private var appInForeground: Boolean = true

    private var downloadJob: Job? = null
    private var pauseRequested: Boolean = false
    private var cancelRequested: Boolean = false

    init {
        scope.launch {
            downloader.cleanupStaleFiles(updatesDir, appConfig.versionCode)
        }
    }

    fun setAppForeground(isForeground: Boolean) {
        appInForeground = isForeground
    }

    fun resolveDownloadUrl(release: AppUpdateResponse): String {
        val candidate = release.downloadUrl?.trim().orEmpty()
        return when {
            candidate.startsWith("https://", ignoreCase = true) ||
                candidate.startsWith("http://", ignoreCase = true) -> candidate
            candidate.startsWith("/") -> appConfig.resolveWebUrl(candidate)
            else -> appConfig.resolveWebUrl(ANDROID_DOWNLOAD_PATH)
        }
    }

    fun targetFor(release: AppUpdateResponse): ApkDownloadTarget = ApkDownloadTarget(
        versionName = release.versionName.orEmpty(),
        versionCode = release.versionCode ?: 0,
        url = resolveDownloadUrl(release),
        sha256 = release.sha256,
    )

    fun browserDownloadUrl(): String {
        val release = _state.value?.release ?: return appConfig.resolveWebUrl(ANDROID_DOWNLOAD_PATH)
        return resolveDownloadUrl(release)
    }

    suspend fun onUpdateAvailable(release: AppUpdateResponse, showDialog: Boolean) {
        val versionCode = release.versionCode ?: return
        val versionName = release.versionName?.takeIf { it.isNotBlank() } ?: return
        if (versionCode <= appConfig.versionCode) return

        val current = _state.value
        if (current != null && current.release.versionCode == versionCode) {
            val mergedRelease = release.copy(
                versionName = versionName,
                sha256 = release.sha256 ?: current.release.sha256,
            )
            _state.update { existing ->
                existing?.copy(
                    release = mergedRelease,
                    dialogVisible = showDialog || existing.dialogVisible,
                    runningInBackground = if (showDialog) false else existing.runningInBackground,
                )
            }
            return
        }

        // Different newer version arrived -> cancel any older download job cleanly.
        if (downloadJob?.isActive == true) {
            cancelRequested = true
            downloadJob?.cancel()
            downloadJob = null
        }

        val target = targetFor(release)
        val saved = downloader.inspectSavedState(updatesDir, target) { file, t ->
            ApkInstaller.verifyApk(context, file, t, appConfig.versionCode)
        }
        val completedFile = saved.completedFile
        val initialState = when {
            completedFile != null -> AppUpdateState(
                release = release,
                phase = AppUpdatePhase.READY_TO_INSTALL,
                downloadedBytes = saved.completedBytes,
                totalBytes = saved.completedBytes,
                apkFilePath = completedFile.absolutePath,
                dialogVisible = showDialog,
            )
            saved.partialBytes > 0L -> AppUpdateState(
                release = release,
                phase = AppUpdatePhase.PAUSED,
                downloadedBytes = saved.partialBytes,
                totalBytes = saved.totalBytes,
                canResume = true,
                dialogVisible = showDialog,
            )
            else -> AppUpdateState(
                release = release,
                phase = AppUpdatePhase.IDLE,
                dialogVisible = showDialog,
            )
        }
        _state.value = initialState
    }

    fun openDialogIfAvailable(): Boolean {
        val current = _state.value ?: return false
        _state.value = current.copy(dialogVisible = true, runningInBackground = false)
        return true
    }

    fun dismissDialog() {
        _state.update { current ->
            if (current == null) null
            else current.copy(
                dialogVisible = false,
                runningInBackground = current.phase == AppUpdatePhase.DOWNLOADING ||
                    current.phase == AppUpdatePhase.VERIFYING,
            )
        }
    }

    fun moveToBackground() {
        _state.update { current ->
            current?.copy(dialogVisible = false, runningInBackground = true)
        }
        _events.tryEmit("已在后台继续下载，可在设置或通知栏查看进度")
    }

    fun startOrResumeDownload() {
        val current = _state.value ?: return
        if (current.phase == AppUpdatePhase.DOWNLOADING || current.phase == AppUpdatePhase.VERIFYING) return

        if (current.phase == AppUpdatePhase.READY_TO_INSTALL && !current.apkFilePath.isNullOrBlank()) {
            val file = File(current.apkFilePath)
            if (file.isFile && file.length() > 0L) {
                triggerInstall()
                return
            }
        }

        val serviceStarted = runCatching {
            val intent = Intent(context, AppUpdateService::class.java).apply {
                action = AppUpdateService.ACTION_START_OR_RESUME
            }
            ContextCompat.startForegroundService(context, intent)
            true
        }.getOrDefault(false)

        if (!serviceStarted) {
            // Fallback inside app scope if foreground service launch is blocked by system policy.
            startDownloadCoroutine(onStateChanged = {}, onFinished = {})
        }
    }

    fun requestPause() {
        val current = _state.value ?: return
        if (current.phase != AppUpdatePhase.DOWNLOADING && current.phase != AppUpdatePhase.VERIFYING) return
        val sent = runCatching {
            val intent = Intent(context, AppUpdateService::class.java).apply {
                action = AppUpdateService.ACTION_PAUSE
            }
            context.startService(intent)
            true
        }.getOrDefault(false)
        if (!sent) {
            pauseDownloadNow()
        }
    }

    fun requestCancel() {
        val sent = runCatching {
            val intent = Intent(context, AppUpdateService::class.java).apply {
                action = AppUpdateService.ACTION_CANCEL
            }
            context.startService(intent)
            true
        }.getOrDefault(false)
        if (!sent) {
            cancelDownloadNow()
        }
    }

    internal fun startDownloadCoroutine(
        onStateChanged: (AppUpdateState) -> Unit,
        onFinished: (AppUpdateState?) -> Unit,
    ) {
        val snapshot = _state.value ?: run {
            onFinished(null)
            return
        }
        if (downloadJob?.isActive == true) return

        pauseRequested = false
        cancelRequested = false

        val downloadingState = snapshot.copy(
            phase = AppUpdatePhase.DOWNLOADING,
            errorMessage = null,
            awaitingInstallPermission = false,
        )
        _state.value = downloadingState
        onStateChanged(downloadingState)

        val target = targetFor(snapshot.release)
        downloadJob = scope.launch {
            var terminalState: AppUpdateState? = null
            try {
                val outcome = downloader.download(
                    updatesDir = updatesDir,
                    target = target,
                    currentInstalledVersionCode = appConfig.versionCode,
                    requireHttps = !appConfig.isDebug,
                    verifyApk = { file, t ->
                        ApkInstaller.verifyApk(context, file, t, appConfig.versionCode)
                    },
                    onEvent = { event ->
                        when (event) {
                            is ApkDownloadEvent.Progress -> {
                                val next = _state.updateAndGet { current ->
                                    if (current == null || current.release.versionCode != target.versionCode) current
                                    else current.copy(
                                        phase = AppUpdatePhase.DOWNLOADING,
                                        downloadedBytes = event.downloadedBytes,
                                        totalBytes = event.totalBytes ?: current.totalBytes,
                                    )
                                }
                                if (next != null) onStateChanged(next)
                            }
                            ApkDownloadEvent.Verifying -> {
                                val next = _state.updateAndGet { current ->
                                    if (current == null || current.release.versionCode != target.versionCode) current
                                    else current.copy(phase = AppUpdatePhase.VERIFYING)
                                }
                                if (next != null) onStateChanged(next)
                            }
                            is ApkDownloadEvent.Completed -> Unit
                        }
                    },
                )

                terminalState = when (outcome) {
                    is ApkDownloadOutcome.Completed -> {
                        val ready = _state.updateAndGet { current ->
                            if (current == null || current.release.versionCode != target.versionCode) current
                            else current.copy(
                                phase = AppUpdatePhase.READY_TO_INSTALL,
                                downloadedBytes = outcome.totalBytes,
                                totalBytes = outcome.totalBytes,
                                apkFilePath = outcome.file.absolutePath,
                                errorMessage = null,
                                canResume = false,
                            )
                        }
                        if (ready != null && appInForeground) {
                            if (ready.dialogVisible) {
                                triggerInstall()
                            } else {
                                _state.update { it?.copy(dialogVisible = true, runningInBackground = false) }
                                _events.tryEmit("新版本 v${target.versionName} 已下载完成，可立即安装")
                            }
                        }
                        _state.value
                    }
                    is ApkDownloadOutcome.Failed -> {
                        _state.updateAndGet { current ->
                            if (current == null || current.release.versionCode != target.versionCode) current
                            else current.copy(
                                phase = AppUpdatePhase.FAILED,
                                downloadedBytes = outcome.downloadedBytes,
                                totalBytes = outcome.totalBytes ?: current.totalBytes,
                                errorMessage = outcome.message,
                                canResume = outcome.canResume,
                            )
                        }
                    }
                }
            } catch (_: CancellationException) {
                val current = _state.value
                terminalState = if (pauseRequested && current != null) {
                    val partLen = downloader.partialApkFile(updatesDir, target.versionCode)
                        .takeIf { it.isFile }?.length() ?: current.downloadedBytes
                    current.copy(
                        phase = AppUpdatePhase.PAUSED,
                        downloadedBytes = partLen,
                        canResume = partLen > 0L,
                        errorMessage = null,
                    ).also { _state.value = it }
                } else if (cancelRequested) {
                    downloader.clearTargetFiles(updatesDir, target.versionCode)
                    current?.copy(
                        phase = AppUpdatePhase.IDLE,
                        downloadedBytes = 0L,
                        totalBytes = null,
                        apkFilePath = null,
                        errorMessage = null,
                        canResume = false,
                        runningInBackground = false,
                    )?.also { _state.value = it }
                } else {
                    current
                }
            } finally {
                downloadJob = null
                onFinished(terminalState)
            }
        }
    }

    internal fun pauseDownloadNow(): AppUpdateState? {
        pauseRequested = true
        cancelRequested = false
        val job = downloadJob
        val current = _state.value ?: return null
        if (job != null && job.isActive) {
            job.cancel()
        }
        val partLen = current.release.versionCode?.let { vc ->
            downloader.partialApkFile(updatesDir, vc).takeIf { it.isFile }?.length()
        } ?: current.downloadedBytes
        val paused = current.copy(
            phase = AppUpdatePhase.PAUSED,
            downloadedBytes = partLen,
            canResume = partLen > 0L,
            errorMessage = null,
        )
        _state.value = paused
        return paused
    }

    internal fun cancelDownloadNow(): AppUpdateState? {
        cancelRequested = true
        pauseRequested = false
        downloadJob?.cancel()
        downloadJob = null
        val current = _state.value ?: return null
        current.release.versionCode?.let { vc ->
            downloader.clearTargetFiles(updatesDir, vc)
        }
        val reset = current.copy(
            phase = AppUpdatePhase.IDLE,
            downloadedBytes = 0L,
            totalBytes = null,
            apkFilePath = null,
            errorMessage = null,
            canResume = false,
            runningInBackground = false,
        )
        _state.value = reset
        return reset
    }

    fun triggerInstall(): InstallTriggerResult {
        val current = _state.value ?: return InstallTriggerResult.Failed("未找到待安装版本。")
        val path = current.apkFilePath ?: return InstallTriggerResult.Failed("未找到已下载的安装包，请重新下载。")
        val file = File(path)
        if (!file.isFile || file.length() <= 0L) {
            _state.update {
                it?.copy(
                    phase = AppUpdatePhase.IDLE,
                    apkFilePath = null,
                    downloadedBytes = 0L,
                    errorMessage = "安装包已被系统清理，请重新下载。",
                    canResume = false,
                )
            }
            return InstallTriggerResult.Failed("安装包已被系统清理，请重新下载。")
        }

        if (!ApkInstaller.canRequestPackageInstalls(context)) {
            _state.update {
                it?.copy(
                    phase = AppUpdatePhase.PERMISSION_REQUIRED,
                    awaitingInstallPermission = true,
                    dialogVisible = true,
                    errorMessage = null,
                )
            }
            return InstallTriggerResult.PermissionRequired
        }

        val target = targetFor(current.release)
        val verification = ApkInstaller.verifyApk(context, file, target, appConfig.versionCode)
        if (!verification.ok) {
            runCatching { file.delete() }
            val msg = verification.errorMessage ?: "安装包校验失败，请重新下载。"
            _state.update {
                it?.copy(
                    phase = AppUpdatePhase.FAILED,
                    apkFilePath = null,
                    downloadedBytes = 0L,
                    canResume = false,
                    errorMessage = msg,
                )
            }
            return InstallTriggerResult.Failed(msg)
        }

        return if (ApkInstaller.launchSystemInstaller(context, file)) {
            _state.update {
                it?.copy(
                    phase = AppUpdatePhase.READY_TO_INSTALL,
                    awaitingInstallPermission = false,
                    errorMessage = null,
                )
            }
            InstallTriggerResult.Launched
        } else {
            val msg = "无法唤起系统安装器，请点击「在浏览器中下载」手动安装。"
            _state.update {
                it?.copy(
                    phase = AppUpdatePhase.FAILED,
                    errorMessage = msg,
                    canResume = false,
                )
            }
            InstallTriggerResult.Failed(msg)
        }
    }

    fun openPermissionSettings() {
        _state.update { it?.copy(awaitingInstallPermission = true) }
        if (!ApkInstaller.openInstallPermissionSettings(context)) {
            _events.tryEmit("无法打开系统安装权限设置，请手动开启「安装未知应用」")
        }
    }

    fun onAppResumed() {
        val current = _state.value ?: return
        if (current.awaitingInstallPermission &&
            current.phase == AppUpdatePhase.PERMISSION_REQUIRED &&
            ApkInstaller.canRequestPackageInstalls(context)
        ) {
            triggerInstall()
        }
    }

    companion object {
        fun formatByteSize(bytes: Long): String {
            val safe = bytes.coerceAtLeast(0L)
            return when {
                safe < 1024L -> "$safe B"
                safe < 1024L * 1024L -> String.format(Locale.US, "%.1f KB", safe / 1024.0)
                safe < 1024L * 1024L * 1024L -> String.format(Locale.US, "%.1f MB", safe / (1024.0 * 1024.0))
                else -> String.format(Locale.US, "%.2f GB", safe / (1024.0 * 1024.0 * 1024.0))
            }
        }

        fun formatSettingsStatus(state: AppUpdateState?): String? {
            if (state == null) return null
            val v = state.release.versionName.orEmpty()
            return when (state.phase) {
                AppUpdatePhase.IDLE -> "发现新版本 v$v"
                AppUpdatePhase.DOWNLOADING -> {
                    val pct = state.progressPercent
                    if (pct != null) "正在下载 v$v · $pct%" else "正在下载 v$v…"
                }
                AppUpdatePhase.PAUSED -> {
                    val pct = state.progressPercent
                    if (pct != null) "v$v 已暂停 · $pct%" else "v$v 下载已暂停"
                }
                AppUpdatePhase.VERIFYING -> "正在校验 v$v…"
                AppUpdatePhase.READY_TO_INSTALL -> "v$v 下载完成，点击安装"
                AppUpdatePhase.PERMISSION_REQUIRED -> "v$v 待授权安装权限"
                AppUpdatePhase.FAILED -> "v$v 下载失败，点击重试"
            }
        }
    }
}

private inline fun <T> MutableStateFlow<T>.updateAndGet(transform: (T) -> T): T {
    while (true) {
        val prev = value
        val next = transform(prev)
        if (compareAndSet(prev, next)) return next
    }
}
