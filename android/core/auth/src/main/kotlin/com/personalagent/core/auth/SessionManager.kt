package com.personalagent.core.auth

import com.personalagent.core.model.SessionState
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class SessionManager @Inject constructor() {
    private val _state = MutableStateFlow<SessionState>(SessionState.Loading)
    val state: StateFlow<SessionState> = _state.asStateFlow()

    fun markLoading() {
        _state.value = SessionState.Loading
    }

    fun markAuthenticated(accountId: String) {
        _state.value = SessionState.Authenticated(accountId)
    }

    fun markSignedOut(notice: String? = null, error: String? = null) {
        _state.value = SessionState.Unauthenticated(notice = notice, error = error)
    }

    fun markUnauthorized(message: String = "登录已过期，请重新登录。") {
        _state.value = SessionState.Unauthenticated(error = message)
    }

    fun markSuspended(message: String = "当前账号已停用。") {
        _state.value = SessionState.Unauthenticated(error = message)
    }

    fun markPasswordChanged(message: String = "密码已更新，请重新登录") {
        _state.value = SessionState.Unauthenticated(notice = message)
    }

    fun clearNotices() {
        val current = _state.value
        if (current is SessionState.Unauthenticated && (current.notice != null || current.error != null)) {
            _state.value = SessionState.Unauthenticated()
        }
    }
}
