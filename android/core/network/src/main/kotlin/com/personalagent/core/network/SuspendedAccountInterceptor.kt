package com.personalagent.core.network

import com.personalagent.core.auth.SessionManager
import com.personalagent.core.auth.TokenVault
import kotlinx.coroutines.runBlocking
import okhttp3.Interceptor
import okhttp3.Response
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class SuspendedAccountInterceptor @Inject constructor(
    private val tokenVault: TokenVault,
    private val sessionManager: SessionManager,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val response = chain.proceed(chain.request())
        if (response.code == 403) {
            val raw = runCatching { response.peekBody(4096).string() }.getOrNull()
            val error = ApiErrorParser.parseHttpError(403, raw, response.headers)
            if (error.isAccountSuspended) {
                runBlocking { tokenVault.clear() }
                sessionManager.markSuspended(error.message)
            }
        }
        return response
    }
}
