package com.personalagent.core.network

import com.personalagent.core.auth.TokenVault
import kotlinx.coroutines.runBlocking
import okhttp3.Interceptor
import okhttp3.Response
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class BearerAuthInterceptor @Inject constructor(
    private val tokenVault: TokenVault,
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        if (original.header("Authorization") != null) {
            return chain.proceed(original)
        }
        val token = tokenVault.currentTokens()?.accessToken
            ?: runBlocking { tokenVault.load()?.accessToken }
        if (token.isNullOrBlank()) {
            return chain.proceed(original)
        }
        val authenticated = original.newBuilder()
            .header("Authorization", "Bearer $token")
            .build()
        return chain.proceed(authenticated)
    }
}
