package com.personalagent.android

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.personalagent.core.auth.SessionManager
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.SessionState
import com.personalagent.core.model.ThemePreference
import com.personalagent.core.network.AuthRepository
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
import javax.inject.Inject

@HiltViewModel
class MainViewModel @Inject constructor(
    val appConfig: AppConfig,
    private val preferencesStore: AppPreferencesStore,
    private val authRepository: AuthRepository,
    private val sessionManager: SessionManager,
) : ViewModel() {

    val themePreference: StateFlow<ThemePreference> = preferencesStore.themePreference.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = ThemePreference.SYSTEM,
    )

    val sessionState: StateFlow<SessionState> = sessionManager.state

    private val _signingOut = MutableStateFlow(false)
    val signingOut: StateFlow<Boolean> = _signingOut.asStateFlow()

    private val _snackbarMessages = MutableSharedFlow<String>(extraBufferCapacity = 4)
    val snackbarMessages: SharedFlow<String> = _snackbarMessages.asSharedFlow()

    init {
        viewModelScope.launch {
            authRepository.bootstrapSession()
        }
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
