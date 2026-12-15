package com.personalagent.feature.auth

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.SelfServicePurpose
import com.personalagent.core.network.AuthRepository
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

enum class AccountAction { SEND, SAVE }

data class AccountSelfServiceUiState(
    val purpose: SelfServicePurpose = SelfServicePurpose.REGISTER,
    val username: String = "",
    val email: String = "",
    val code: String = "",
    val password: String = "",
    val confirmation: String = "",
    val showMismatch: Boolean = false,
    val sent: Boolean = false,
    val remainingSeconds: Int = 0,
    val action: AccountAction? = null,
    val loadingEmail: Boolean = false,
    val error: String = "",
    val notice: String = "",
    val finishedMessage: String? = null,
) {
    val busy: Boolean get() = action != null
    val isRegister: Boolean get() = purpose == SelfServicePurpose.REGISTER
    val isChange: Boolean get() = purpose == SelfServicePurpose.CHANGE
    val passwordMismatch: Boolean get() = isRegister && password != confirmation
    val showMismatchError: Boolean get() = showMismatch && passwordMismatch
    val canSendCode: Boolean
        get() = !busy && remainingSeconds <= 0 && email.trim().contains("@")
    val canSubmit: Boolean
        get() = !busy &&
            email.trim().contains("@") &&
            code.length == 6 &&
            password.length in 12..128 &&
            (!isRegister || (username.trim().length in 3..64 && confirmation.isNotEmpty()))
}

@HiltViewModel
class AccountSelfServiceViewModel @Inject constructor(
    private val authRepository: AuthRepository,
) : ViewModel() {
    private val _uiState = MutableStateFlow(AccountSelfServiceUiState())
    val uiState: StateFlow<AccountSelfServiceUiState> = _uiState.asStateFlow()
    private var countdownJob: Job? = null
    private var initializedPurpose: SelfServicePurpose? = null

    fun initialize(purpose: SelfServicePurpose) {
        if (initializedPurpose == purpose) return
        initializedPurpose = purpose
        countdownJob?.cancel()
        _uiState.value = AccountSelfServiceUiState(
            purpose = purpose,
            loadingEmail = purpose == SelfServicePurpose.CHANGE,
        )
        if (purpose == SelfServicePurpose.CHANGE) {
            loadVerifiedEmail()
        }
    }

    private fun loadVerifiedEmail() {
        viewModelScope.launch {
            _uiState.update { it.copy(loadingEmail = true, error = "") }
            authRepository.fetchVerifiedEmail()
                .onSuccess { email ->
                    _uiState.update { it.copy(email = email, loadingEmail = false) }
                }
                .onFailure { failure ->
                    _uiState.update {
                        it.copy(
                            loadingEmail = false,
                            error = failure.message ?: "无法读取已验证邮箱，请重试。",
                        )
                    }
                }
        }
    }

    fun onUsernameChange(value: String) {
        if (value.length <= 64) {
            _uiState.update { it.copy(username = value, error = "") }
        }
    }

    fun onEmailChange(value: String) {
        if (!_uiState.value.isChange && value.length <= 254) {
            _uiState.update { it.copy(email = value, error = "") }
        }
    }

    fun onCodeChange(value: String) {
        _uiState.update { it.copy(code = value.filter { c -> c.isDigit() }.take(6), error = "") }
    }

    fun onPasswordChange(value: String) {
        if (value.length <= 128) {
            _uiState.update { it.copy(password = value, error = "") }
        }
    }

    fun onConfirmationChange(value: String) {
        if (value.length <= 128) {
            _uiState.update { it.copy(confirmation = value, showMismatch = it.showMismatch || value.isNotEmpty(), error = "") }
        }
    }

    fun sendCode() {
        val state = _uiState.value
        if (!state.canSendCode) return
        viewModelScope.launch {
            _uiState.update { it.copy(action = AccountAction.SEND, error = "", notice = "") }
            authRepository.sendVerificationCode(state.purpose, state.email)
                .onSuccess { retryAfter ->
                    val seconds = retryAfter.coerceAtLeast(1)
                    _uiState.update {
                        it.copy(
                            action = null,
                            sent = true,
                            remainingSeconds = seconds,
                            notice = if (state.purpose == SelfServicePurpose.RESET) {
                                "若邮箱可用于找回密码，验证码将发送到该邮箱。"
                            } else {
                                "验证码已发送，请查收。"
                            },
                        )
                    }
                    startCountdown(seconds)
                }
                .onFailure { failure ->
                    val apiErr = failure as? ApiException
                    if (apiErr?.status == 429) {
                        val seconds = (apiErr.retryAfterSeconds ?: 60).coerceAtLeast(1)
                        _uiState.update {
                            it.copy(
                                action = null,
                                sent = true,
                                remainingSeconds = seconds,
                                error = apiErr.message,
                            )
                        }
                        startCountdown(seconds)
                    } else {
                        _uiState.update {
                            it.copy(
                                action = null,
                                error = failure.message ?: "发送失败，请稍后重试。",
                            )
                        }
                    }
                }
        }
    }

    fun submit() {
        val state = _uiState.value
        if (state.busy) return
        if (state.passwordMismatch) {
            _uiState.update { it.copy(showMismatch = true) }
            return
        }
        if (!state.canSubmit) return
        viewModelScope.launch {
            _uiState.update { it.copy(action = AccountAction.SAVE, error = "", notice = "") }
            authRepository.confirmSelfService(
                purpose = state.purpose,
                email = state.email,
                username = state.username,
                code = state.code,
                password = state.password,
            ).onSuccess { message ->
                countdownJob?.cancel()
                _uiState.update {
                    it.copy(
                        action = null,
                        password = "",
                        confirmation = "",
                        finishedMessage = message,
                    )
                }
            }.onFailure { failure ->
                _uiState.update {
                    it.copy(
                        action = null,
                        error = failure.message ?: "操作失败，请重试。",
                    )
                }
            }
        }
    }

    fun consumeFinishedMessage() {
        _uiState.update { it.copy(finishedMessage = null) }
    }

    private fun startCountdown(seconds: Int) {
        countdownJob?.cancel()
        countdownJob = viewModelScope.launch {
            var remaining = seconds
            while (remaining > 0) {
                delay(1_000)
                remaining -= 1
                _uiState.update { it.copy(remainingSeconds = remaining) }
            }
        }
    }
}
