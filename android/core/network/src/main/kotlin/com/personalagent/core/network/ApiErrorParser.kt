package com.personalagent.core.network

import com.personalagent.core.model.ApiErrorEnvelope
import com.personalagent.core.model.ApiException
import kotlinx.serialization.json.Json
import okhttp3.Headers
import retrofit2.HttpException
import java.io.IOException

object ApiErrorParser {
    private val json = Json { ignoreUnknownKeys = true }

    fun parseHttpError(
        status: Int,
        rawBody: String?,
        headers: Headers? = null,
        fallbackMessage: String = "请求失败，请重试。",
    ): ApiException {
        val envelope = rawBody
            ?.takeIf { it.isNotBlank() }
            ?.let { runCatching { json.decodeFromString<ApiErrorEnvelope>(it) }.getOrNull() }
        val payload = envelope?.error
        val requestId = payload?.requestId ?: headers?.get("X-Request-Id")
        val retryAfter = headers?.get("Retry-After")?.trim()?.toIntOrNull()
        val message = when {
            status >= 500 -> fallbackMessage
            !payload?.message.isNullOrBlank() -> payload!!.message
            else -> fallbackMessage
        }
        return ApiException(
            status = status,
            code = payload?.code ?: "HTTP_$status",
            message = message,
            requestId = requestId,
            quote = payload?.quote,
            retryAfterSeconds = retryAfter,
        )
    }

    fun fromThrowable(
        throwable: Throwable,
        fallbackMessage: String = "请求失败，请重试。",
        networkMessage: String = "无法连接服务器，请检查网络后重试。",
    ): ApiException = when (throwable) {
        is ApiException -> throwable
        is HttpException -> {
            val response = throwable.response()
            val raw = runCatching { response?.errorBody()?.string() }.getOrNull()
            parseHttpError(
                status = throwable.code(),
                rawBody = raw,
                headers = response?.headers(),
                fallbackMessage = fallbackMessage,
            )
        }
        is IOException -> ApiException(
            status = 0,
            code = "NETWORK_ERROR",
            message = networkMessage,
        )
        else -> ApiException(
            status = 0,
            code = "UNKNOWN_ERROR",
            message = throwable.message?.takeIf { it.isNotBlank() } ?: fallbackMessage,
        )
    }
}
