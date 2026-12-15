package com.personalagent.feature.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.LoginChallenge
import com.personalagent.core.model.LoginOutcome
import com.personalagent.core.network.AuthRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

enum class LoginPhase { CHALLENGE, LOGIN, IDLE }

data class LoginUiState(
    val username: String = "",
    val password: String = "",
    val captchaCode: String = "",
    val challenge: LoginChallenge? = null,
    val phase: LoginPhase = LoginPhase.CHALLENGE,
    val error: String = "",
    val adminRedirectUrl: String? = null,
    val selfServiceEnabled: Boolean = false,
) {
    val busy: Boolean get() = phase != LoginPhase.IDLE
    val canSubmit: Boolean
        get() = !busy &&
            challenge != null &&
            username.trim().isNotEmpty() &&
            password.isNotEmpty() &&
            captchaCode.length == 6 &&
            captchaCode.all { it.isDigit() }
}

@HiltViewModel
class LoginViewModel @Inject constructor(
    appConfig: AppConfig,
    private val authRepository: AuthRepository,
) : ViewModel() {
    private val _uiState = MutableStateFlow(LoginUiState(selfServiceEnabled = appConfig.selfServiceEnabled))
    val uiState: StateFlow<LoginUiState> = _uiState.asStateFlow()

    init {
        refreshChallenge()
    }

    fun onUsernameChange(value: String) {
        if (value.length <= 255) {
            _uiState.update { it.copy(username = value, error = "") }
        }
    }

    fun onPasswordChange(value: String) {
        if (value.length <= 1024) {
            _uiState.update { it.copy(password = value, error = "") }
        }
    }

    fun onCaptchaCodeChange(value: String) {
        val digitsOnly = value.filter { it.isDigit() }.take(6)
        _uiState.update { it.copy(captchaCode = digitsOnly, error = "") }
    }

    fun dismissAdminRedirect() {
        _uiState.update { it.copy(adminRedirectUrl = null) }
    }

    fun refreshChallenge(clearError: Boolean = true) {
        val previousId = _uiState.value.challenge?.id
        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    phase = LoginPhase.CHALLENGE,
                    challenge = null,
                    captchaCode = "",
                    error = if (clearError) "" else it.error,
                )
            }
            authRepository.fetchChallenge(previousId = previousId)
                .onSuccess { challenge ->
                    _uiState.update { it.copy(challenge = challenge, phase = LoginPhase.IDLE) }
                }
                .onFailure { failure ->
                    _uiState.update {
                        it.copy(
                            phase = LoginPhase.IDLE,
                            error = failure.message ?: "无法加载数字验证码。",
                        )
                    }
                }
        }
    }

    fun submit() {
        val state = _uiState.value
        val challenge = state.challenge ?: return
        if (!state.canSubmit) return
        viewModelScope.launch {
            _uiState.update { it.copy(phase = LoginPhase.LOGIN, error = "") }
            authRepository.login(
                username = state.username,
                password = state.password,
                code = state.captchaCode,
                challengeId = challenge.id,
            ).onSuccess { outcome ->
                when (outcome) {
                    is LoginOutcome.Authenticated -> {
                        _uiState.update {
                            it.copy(
                                password = "",
                                captchaCode = "",
                                phase = LoginPhase.IDLE,
                                error = "",
                            )
                        }
                    }
                    is LoginOutcome.AdminRedirect -> {
                        _uiState.update {
                            it.copy(
                                password = "",
                                captchaCode = "",
                                phase = LoginPhase.IDLE,
                                adminRedirectUrl = outcome.webUrl,
                            )
                        }
                        refreshChallenge(clearError = false)
                    }
                }
            }.onFailure { failure ->
                _uiState.update {
                    it.copy(
                        error = failure.message ?: "无法登录，请重试。",
                    )
                }
                refreshChallenge(clearError = false)
            }
        }
    }
}
