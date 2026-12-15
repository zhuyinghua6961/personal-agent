package com.personalagent.core.network

import com.personalagent.core.auth.SessionManager
import com.personalagent.core.auth.TokenVault
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.ChallengeRequest
import com.personalagent.core.model.LoginChallenge
import com.personalagent.core.model.LoginOutcome
import com.personalagent.core.model.MobileLoginRequest
import com.personalagent.core.model.MobileLogoutRequest
import com.personalagent.core.model.SelfServiceCodeRequest
import com.personalagent.core.model.SelfServiceConfirmRequest
import com.personalagent.core.model.SelfServicePurpose
import com.personalagent.core.model.TokenPair
import retrofit2.HttpException
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class AuthRepository @Inject constructor(
    private val appConfig: AppConfig,
    private val publicAuthApi: PublicAuthApi,
    private val authenticatedAuthApi: AuthenticatedAuthApi,
    private val tokenVault: TokenVault,
    private val sessionManager: SessionManager,
) {
    /**
     * Restores persisted tokens on cold start and validates session via /v1/me
     * (which transparently refreshes expired access tokens via TokenRefreshAuthenticator).
     */
    suspend fun bootstrapSession() {
        sessionManager.markLoading()
        val stored = tokenVault.load()
        if (stored == null) {
            sessionManager.markSignedOut()
            return
        }
        runCatching { authenticatedAuthApi.me() }
            .onSuccess { me ->
                sessionManager.markAuthenticated(me.id)
            }
            .onFailure { throwable ->
                val error = ApiErrorParser.fromThrowable(
                    throwable = throwable,
                    fallbackMessage = "无法连接登录服务，请重试。",
                    networkMessage = "无法连接登录服务，请重试。",
                )
                if (error.isAccountSuspended) {
                    tokenVault.clear()
                    sessionManager.markSuspended(error.message)
                } else if (error.isUnauthorized) {
                    tokenVault.clear()
                    sessionManager.markUnauthorized(error.message)
                } else {
                    // Transient network/5xx error: keep tokens, show retryable error on entry screen.
                    sessionManager.markSignedOut(error = error.message)
                }
            }
    }

    suspend fun fetchChallenge(previousId: String? = null): Result<LoginChallenge> = runCatching {
        publicAuthApi.challenge(ChallengeRequest(previousId = previousId))
    }.recoverCatching { throwable ->
        throw ApiErrorParser.fromThrowable(
            throwable = throwable,
            fallbackMessage = "验证码加载失败，请刷新重试。",
            networkMessage = "无法加载数字验证码，请检查网络连接。",
        )
    }

    suspend fun login(
        username: String,
        password: String,
        code: String,
        challengeId: String,
    ): Result<LoginOutcome> = runCatching {
        val response = publicAuthApi.login(
            MobileLoginRequest(
                username = username.trim(),
                password = password,
                code = code.trim(),
                challengeId = challengeId,
            ),
        )
        if (response.path.startsWith("/admin/")) {
            return@runCatching LoginOutcome.AdminRedirect(
                adminPath = response.path,
                webUrl = appConfig.resolveWebUrl(response.path),
            )
        }
        val access = response.accessToken
        val accessExp = response.accessExpiresAt
        val refresh = response.refreshToken
        val refreshExp = response.refreshExpiresAt
        if (access.isNullOrBlank() || accessExp.isNullOrBlank() || refresh.isNullOrBlank() || refreshExp.isNullOrBlank()) {
            throw ApiException(500, "INVALID_LOGIN_RESPONSE", "登录响应无效，请重试。")
        }
        tokenVault.save(
            TokenPair(
                accessToken = access,
                accessExpiresAt = accessExp,
                refreshToken = refresh,
                refreshExpiresAt = refreshExp,
            ),
        )
        val me = authenticatedAuthApi.me()
        sessionManager.markAuthenticated(me.id)
        LoginOutcome.Authenticated(me.id)
    }.recoverCatching { throwable ->
        throw ApiErrorParser.fromThrowable(
            throwable = throwable,
            fallbackMessage = "登录失败，请重试。",
            networkMessage = "无法连接登录服务，请检查网络后重试。",
        )
    }

    suspend fun logout(): Result<Unit> = runCatching {
        val current = tokenVault.currentTokens() ?: tokenVault.load()
        if (current != null) {
            val response = publicAuthApi.logout(
                authorization = "Bearer ${current.accessToken}",
                body = MobileLogoutRequest(refreshToken = current.refreshToken),
            )
            if (!response.isSuccessful && response.code() != 401) {
                throw ApiErrorParser.parseHttpError(
                    status = response.code(),
                    rawBody = runCatching { response.errorBody()?.string() }.getOrNull(),
                    headers = response.headers(),
                    fallbackMessage = "退出失败，请重试。",
                )
            }
        }
        tokenVault.clear()
        sessionManager.markSignedOut()
    }.recoverCatching { throwable ->
        throw ApiErrorParser.fromThrowable(
            throwable = throwable,
            fallbackMessage = "退出失败，请重试。",
            networkMessage = "退出失败，请检查网络后重试。",
        )
    }

    suspend fun fetchVerifiedEmail(): Result<String> = runCatching {
        authenticatedAuthApi.verifiedEmail().email
    }.recoverCatching { throwable ->
        val parsed = ApiErrorParser.fromThrowable(
            throwable = throwable,
            fallbackMessage = "无法读取已验证邮箱，请重试。",
        )
        if (parsed.status == 400) {
            throw ApiException(400, parsed.code, "当前账号需要已验证的邮箱。", parsed.requestId)
        }
        throw parsed
    }

    suspend fun sendVerificationCode(purpose: SelfServicePurpose, email: String?): Result<Int> = runCatching {
        when (purpose) {
            SelfServicePurpose.CHANGE -> authenticatedAuthApi.sendChangePasswordCode().retryAfter
            SelfServicePurpose.REGISTER, SelfServicePurpose.RESET ->
                publicAuthApi.sendPublicCode(purpose.apiPathSegment, SelfServiceCodeRequest(email = email?.trim())).retryAfter
        }
    }.recoverCatching { throwable ->
        throw ApiErrorParser.fromThrowable(
            throwable = throwable,
            fallbackMessage = "发送失败，请稍后重试。",
        )
    }

    suspend fun confirmSelfService(
        purpose: SelfServicePurpose,
        email: String?,
        username: String?,
        code: String,
        password: String,
    ): Result<String> = runCatching {
        val request = SelfServiceConfirmRequest(
            email = if (purpose == SelfServicePurpose.CHANGE) null else email?.trim(),
            username = if (purpose == SelfServicePurpose.REGISTER) username?.trim() else null,
            code = code.trim(),
            password = password,
        )
        val response = when (purpose) {
            SelfServicePurpose.CHANGE -> authenticatedAuthApi.confirmChangePassword(request)
            SelfServicePurpose.REGISTER, SelfServicePurpose.RESET ->
                publicAuthApi.confirmPublicAccount(purpose.apiPathSegment, request)
        }
        if (!response.isSuccessful) {
            throw HttpException(response)
        }
        when (purpose) {
            SelfServicePurpose.REGISTER -> "注册成功，请登录。"
            SelfServicePurpose.RESET -> "密码已更新，请重新登录"
            SelfServicePurpose.CHANGE -> {
                tokenVault.clear()
                sessionManager.markPasswordChanged("密码已更新，请重新登录")
                "密码已更新，请重新登录"
            }
        }
    }.recoverCatching { throwable ->
        throw ApiErrorParser.fromThrowable(
            throwable = throwable,
            fallbackMessage = "操作失败，请重试。",
        )
    }
}
