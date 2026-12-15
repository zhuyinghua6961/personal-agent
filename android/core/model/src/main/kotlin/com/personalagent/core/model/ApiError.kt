package com.personalagent.core.model

import kotlinx.serialization.Serializable

/**
 * Fixed-point pricing quote per 1M tokens.
 * Monetary strings MUST NEVER be converted to Double/Float.
 */
@Serializable
data class BillingQuote(
    val version: String,
    val currency: String,
    val input: String,
    val cacheRead: String,
    val cacheWrite: String,
    val output: String,
)

@Serializable
data class BillingCapabilities(
    val wallet: Boolean = false,
    val redemption: Boolean = false,
)

@Serializable
data class ApiErrorPayload(
    val code: String = "REQUEST_FAILED",
    val message: String = "请求失败，请重试。",
    val requestId: String? = null,
    val quote: BillingQuote? = null,
)

@Serializable
data class ApiErrorEnvelope(
    val error: ApiErrorPayload? = null,
)

class ApiException(
    val status: Int,
    val code: String,
    override val message: String,
    val requestId: String? = null,
    val quote: BillingQuote? = null,
    val retryAfterSeconds: Int? = null,
) : Exception(message) {
    val isUnauthorized: Boolean get() = status == 401
    val isAccountSuspended: Boolean get() = status == 403 && code == "ACCOUNT_SUSPENDED"
    val isTokenReused: Boolean get() = status == 401 && code == "TOKEN_REUSED"
    val isPriceChanged: Boolean get() = status == 409 && code == "BILLING_PRICE_CHANGED"
}
