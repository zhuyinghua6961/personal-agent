package com.personalagent.core.network

import okhttp3.Headers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ApiErrorParserTest {
    @Test
    fun parsesBillingPriceChangedWithFixedPointQuote() {
        val body = """
            {
              "error": {
                "code": "BILLING_PRICE_CHANGED",
                "message": "模型价格已更新，请核对当前价格后重新发送。",
                "requestId": "req-123",
                "quote": {
                  "version": "ver-2",
                  "currency": "CNY",
                  "input": "2.000000",
                  "cacheRead": "0.500000",
                  "cacheWrite": "2.500000",
                  "output": "8.000000"
                }
              }
            }
        """.trimIndent()
        val error = ApiErrorParser.parseHttpError(409, body)
        assertTrue(error.isPriceChanged)
        assertEquals("req-123", error.requestId)
        assertEquals("ver-2", error.quote?.version)
        assertEquals("0.500000", error.quote?.cacheRead)
    }

    @Test
    fun parsesRetryAfterAndSanitizes5xxMessage() {
        val headers = Headers.headersOf("Retry-After", "45", "X-Request-Id", "req-hdr")
        val rateLimited = ApiErrorParser.parseHttpError(
            status = 429,
            rawBody = """{"error":{"code":"CODE_RATE_LIMITED","message":"操作过于频繁"}}""",
            headers = headers,
        )
        assertEquals(45, rateLimited.retryAfterSeconds)
        assertEquals("req-hdr", rateLimited.requestId)
        assertEquals("操作过于频繁", rateLimited.message)

        val serverErr = ApiErrorParser.parseHttpError(
            status = 500,
            rawBody = """{"error":{"code":"INTERNAL_ERROR","message":"secret stack"}}""",
            fallbackMessage = "操作失败，请重试。",
        )
        assertEquals("操作失败，请重试。", serverErr.message)
    }
}
