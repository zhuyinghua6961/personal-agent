package com.personalagent.android

import android.content.Intent
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.personalagent.android.update.AppUpdateManager
import com.personalagent.android.update.AppUpdatePhase
import com.personalagent.android.update.AppUpdateService
import com.personalagent.android.update.AppUpdateState
import com.personalagent.core.auth.SessionManager
import com.personalagent.core.model.AppChangelog
import com.personalagent.core.model.AppChangelogRelease
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.AppDeepLink
import com.personalagent.core.model.DeepLinkParser
import com.personalagent.core.model.SessionState
import com.personalagent.core.model.ThemePreference
import com.personalagent.core.network.AppUpdateApi
import com.personalagent.core.network.AppUpdateResponse
import com.personalagent.core.network.AuthRepository
import com.personalagent.core.network.WorkspaceRepository
import com.personalagent.core.storage.AppPreferencesStore
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException
import retrofit2.HttpException
import java.io.IOException
import javax.inject.Inject

@HiltViewModel
class MainViewModel @Inject constructor(
    val appConfig: AppConfig,
    private val appChangelog: AppChangelog,
    private val preferencesStore: AppPreferencesStore,
    private val authRepository: AuthRepository,
    private val sessionManager: SessionManager,
    private val workspaceRepository: WorkspaceRepository,
    private val appUpdateApi: AppUpdateApi,
    private val appUpdateManager: AppUpdateManager,
) : ViewModel() {

    val changelogReleases: List<AppChangelogRelease> = appChangelog.releases

    val themePreference: StateFlow<ThemePreference> = preferencesStore.themePreference.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = ThemePreference.SYSTEM,
    )

    val sessionState: StateFlow<SessionState> = sessionManager.state

    private val _signingOut = MutableStateFlow(false)
    val signingOut: StateFlow<Boolean> = _signingOut.asStateFlow()

    private val _pendingDeepLink = MutableStateFlow<AppDeepLink?>(null)
    val pendingDeepLink: StateFlow<AppDeepLink?> = _pendingDeepLink.asStateFlow()

    private val _snackbarMessages = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val snackbarMessages: SharedFlow<String> = _snackbarMessages.asSharedFlow()

    val updateState: StateFlow<AppUpdateState?> = appUpdateManager.state

    private val _checkingUpdate = MutableStateFlow(false)
    val checkingUpdate: StateFlow<Boolean> = _checkingUpdate.asStateFlow()

    private var syncedAccountId: String? = null

    init {
        viewModelScope.launch {
            sessionManager.state.collect { state ->
                when (state) {
                    is SessionState.Authenticated -> {
                        if (syncedAccountId != state.accountId) {
                            if (syncedAccountId != null) {
                                workspaceRepository.stopAndClear()
                            }
                            syncedAccountId = state.accountId
                            workspaceRepository.startSync()
                        }
                    }
                    is SessionState.Unauthenticated -> {
                        if (syncedAccountId != null) {
                            syncedAccountId = null
                            workspaceRepository.stopAndClear()
                        }
                    }
                    SessionState.Loading -> Unit
                }
            }
        }
        viewModelScope.launch {
            appUpdateManager.events.collect { msg ->
                _snackbarMessages.tryEmit(msg)
            }
        }
        viewModelScope.launch {
            authRepository.bootstrapSession()
        }
        viewModelScope.launch {
            checkForAppUpdate()?.let { available ->
                appUpdateManager.onUpdateAvailable(available, showDialog = true)
            }
        }
    }

    private suspend fun checkForAppUpdate(): AppUpdateResponse? = try {
        appUpdateApi.check(BuildConfig.VERSION_CODE).takeIf { update ->
            update.updateAvailable && !update.versionName.isNullOrBlank() &&
                (update.versionCode ?: 0) > BuildConfig.VERSION_CODE
        }
    } catch (_: IOException) {
        null
    } catch (_: HttpException) {
        null
    } catch (_: SerializationException) {
        null
    }

    fun checkForAppUpdateManually() {
        val current = updateState.value
        if (current != null && current.phase != AppUpdatePhase.IDLE) {
            appUpdateManager.openDialogIfAvailable()
            return
        }
        if (_checkingUpdate.value) return
        viewModelScope.launch {
            _checkingUpdate.value = true
            try {
                val response = appUpdateApi.check(BuildConfig.VERSION_CODE)
                val available = response.takeIf { update ->
                    update.updateAvailable && !update.versionName.isNullOrBlank() &&
                        (update.versionCode ?: 0) > BuildConfig.VERSION_CODE
                }
                if (available != null) {
                    appUpdateManager.onUpdateAvailable(available, showDialog = true)
                } else {
                    _snackbarMessages.tryEmit("当前已是最新版本（v${BuildConfig.VERSION_NAME}）")
                }
            } catch (_: IOException) {
                _snackbarMessages.tryEmit("网络异常，无法检查更新，请稍后重试。")
            } catch (_: HttpException) {
                _snackbarMessages.tryEmit("暂时无法检查更新，请稍后重试。")
            } catch (_: SerializationException) {
                _snackbarMessages.tryEmit("版本信息解析失败，请稍后重试。")
            } finally {
                _checkingUpdate.value = false
            }
        }
    }

    fun dismissAppUpdate() {
        appUpdateManager.dismissDialog()
    }

    fun runAppUpdateInBackground() {
        appUpdateManager.moveToBackground()
    }

    fun startOrResumeAppUpdate() {
        appUpdateManager.startOrResumeDownload()
    }

    fun pauseAppUpdate() {
        appUpdateManager.requestPause()
    }

    fun cancelAppUpdate() {
        appUpdateManager.requestCancel()
    }

    fun installAppUpdate() {
        appUpdateManager.triggerInstall()
    }

    fun openInstallPermissionSettings() {
        appUpdateManager.openPermissionSettings()
    }

    fun browserDownloadUrl(): String = appUpdateManager.browserDownloadUrl()

    fun onActivityResumed() {
        appUpdateManager.onAppResumed()
    }

    fun onForegroundChanged(isForeground: Boolean) {
        workspaceRepository.setForeground(isForeground)
        appUpdateManager.setAppForeground(isForeground)
        if (isForeground) {
            appUpdateManager.onAppResumed()
        }
    }

    fun onNetworkChanged(isOnline: Boolean) {
        workspaceRepository.setOnline(isOnline)
    }

    fun showSnackbar(message: String) {
        _snackbarMessages.tryEmit(message)
    }

    fun handleIncomingIntent(intent: Intent?) {
        if (intent?.getBooleanExtra(AppUpdateService.EXTRA_OPEN_UPDATE, false) == true) {
            intent.removeExtra(AppUpdateService.EXTRA_OPEN_UPDATE)
            appUpdateManager.openDialogIfAvailable()
        }
        handleIncomingUrl(intent?.dataString)
    }

    fun handleIncomingUrl(rawUrl: String?) {
        DeepLinkParser.parse(rawUrl)?.let { parsed ->
            _pendingDeepLink.value = parsed
        }
    }

    fun consumeDeepLink() {
        _pendingDeepLink.value = null
    }

    fun selectTheme(preference: ThemePreference) {
        viewModelScope.launch {
            preferencesStore.setThemePreference(preference)
            val label = when (preference) {
                ThemePreference.SYSTEM -> "外观已跟随系统"
                ThemePreference.LIGHT -> "已切换至浅色模式"
                ThemePreference.DARK -> "已切换至暗色模式"
            }
            _snackbarMessages.tryEmit(label)
        }
    }

    fun showNoticeOnLogin(message: String) {
        sessionManager.markSignedOut(notice = message)
    }

    fun signOut() {
        if (_signingOut.value) return
        viewModelScope.launch {
            _signingOut.value = true
            authRepository.logout()
                .onSuccess {
                    _snackbarMessages.tryEmit("已退出登录")
                }
                .onFailure { failure ->
                    _snackbarMessages.tryEmit(failure.message ?: "退出失败，请重试。")
                }
            _signingOut.value = false
        }
    }
}
