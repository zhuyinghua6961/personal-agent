package com.personalagent.core.network

import com.personalagent.core.auth.SessionManager
import com.personalagent.core.auth.TokenVault
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.MobileRefreshRequest
import com.personalagent.core.model.MobileRefreshResponse
import com.personalagent.core.model.TokenPair
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import okhttp3.Authenticator
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.Route
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class TokenRefreshAuthenticator @Inject constructor(
    private val appConfig: AppConfig,
    @UnauthenticatedClient private val refreshClient: OkHttpClient,
    private val tokenVault: TokenVault,
    private val sessionManager: SessionManager,
    private val json: Json,
) : Authenticator {
    private val lock = Any()

    override fun authenticate(route: Route?, response: Response): Request? {
        // Avoid infinite retry loops if server rejects the freshly rotated token as well.
        if (responseCount(response) >= 2) {
            return null
        }

        val failedToken = response.request.header("Authorization")
            ?.removePrefix("Bearer ")
            ?.takeIf { it.isNotBlank() }

        synchronized(lock) {
            val current = tokenVault.currentTokens() ?: runBlocking { tokenVault.load() }
            if (current == null) {
                sessionManager.markUnauthorized()
                return null
            }

            // Another concurrent request already rotated the token while we waited on the lock.
            if (failedToken != null && current.accessToken != failedToken) {
                return response.request.newBuilder()
                    .header("Authorization", "Bearer ${current.accessToken}")
                    .build()
            }

            val refreshUrl = "${appConfig.normalizedOrigin}/v1/mobile/session/refresh"
            val payload = json.encodeToString(MobileRefreshRequest(refreshToken = current.refreshToken))
            val refreshRequest = Request.Builder()
                .url(refreshUrl)
                .post(payload.toRequestBody(JSON_MEDIA_TYPE))
                .build()

            val refreshResponse = runCatching { refreshClient.newCall(refreshRequest).execute() }
                .getOrNull() ?: return null // Transient network outage: keep tokens intact.

            refreshResponse.use { res ->
                val rawBody = runCatching { res.body?.string() }.getOrNull()
                if (res.isSuccessful && !rawBody.isNullOrBlank()) {
                    val rotated = runCatching { json.decodeFromString<MobileRefreshResponse>(rawBody) }
                        .getOrNull() ?: return null
                    val nextPair = TokenPair(
                        accessToken = rotated.accessToken,
                        accessExpiresAt = rotated.accessExpiresAt,
                        refreshToken = rotated.refreshToken,
                        refreshExpiresAt = rotated.refreshExpiresAt,
                    )
                    runBlocking { tokenVault.save(nextPair) }
                    return response.request.newBuilder()
                        .header("Authorization", "Bearer ${nextPair.accessToken}")
                        .build()
                }

                if (res.code == 401 || res.code == 403) {
                    val apiError = ApiErrorParser.parseHttpError(res.code, rawBody, res.headers)
                    runBlocking { tokenVault.clear() }
                    if (apiError.isAccountSuspended) {
                        sessionManager.markSuspended(apiError.message)
                    } else {
                        sessionManager.markUnauthorized(apiError.message)
                    }
                }
                // For 5xx or 429, preserve stored tokens so the user can retry later.
                return null
            }
        }
    }

    private fun responseCount(response: Response): Int {
        var count = 1
        var prior = response.priorResponse
        while (prior != null) {
            count++
            prior = prior.priorResponse
        }
        return count
    }

    private companion object {
        val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}
