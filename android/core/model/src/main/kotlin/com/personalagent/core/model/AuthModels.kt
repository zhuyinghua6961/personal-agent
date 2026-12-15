package com.personalagent.core.model

import kotlinx.serialization.Serializable

@Serializable
data class ChallengeRequest(
    val previousId: String? = null,
)

@Serializable
data class LoginChallenge(
    val id: String,
    val image: String,
)

@Serializable
data class MobileLoginRequest(
    val username: String,
    val password: String,
    val code: String,
    val challengeId: String,
)

@Serializable
data class MobileLoginResponse(
    val accessToken: String? = null,
    val accessExpiresAt: String? = null,
    val refreshToken: String? = null,
    val refreshExpiresAt: String? = null,
    val path: String = "/",
)

@Serializable
data class MobileRefreshRequest(
    val refreshToken: String,
)

@Serializable
data class MobileRefreshResponse(
    val accessToken: String,
    val accessExpiresAt: String,
    val refreshToken: String,
    val refreshExpiresAt: String,
)

@Serializable
data class MobileLogoutRequest(
    val refreshToken: String? = null,
)

@Serializable
data class MeResponse(
    val id: String,
)

@Serializable
data class SessionDestination(
    val path: String,
)

@Serializable
data class SelfServiceCodeRequest(
    val email: String? = null,
)

@Serializable
data class SelfServiceCodeResponse(
    val retryAfter: Int = 60,
)

@Serializable
data class SelfServiceConfirmRequest(
    val email: String? = null,
    val username: String? = null,
    val code: String,
    val password: String,
)

@Serializable
data class VerifiedEmailResponse(
    val email: String,
)

@Serializable
data class TokenPair(
    val accessToken: String,
    val accessExpiresAt: String,
    val refreshToken: String,
    val refreshExpiresAt: String,
)

enum class SelfServicePurpose(val apiPathSegment: String, val title: String) {
    REGISTER("register", "注册账号"),
    RESET("reset", "找回密码"),
    CHANGE("change", "修改密码"),
}

sealed interface SessionState {
    data object Loading : SessionState
    data class Unauthenticated(
        val notice: String? = null,
        val error: String? = null,
    ) : SessionState

    data class Authenticated(val accountId: String) : SessionState
}

sealed interface LoginOutcome {
    data class Authenticated(val accountId: String) : LoginOutcome
    data class AdminRedirect(val adminPath: String, val webUrl: String) : LoginOutcome
}
