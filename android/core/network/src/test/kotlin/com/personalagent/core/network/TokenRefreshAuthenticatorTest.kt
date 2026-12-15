package com.personalagent.core.network

import com.personalagent.core.auth.SessionManager
import com.personalagent.core.auth.TokenVault
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.SessionState
import com.personalagent.core.model.TokenPair
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

private class FakeTokenVault(initial: TokenPair?) : TokenVault {
    private val state = MutableStateFlow(initial)
    override val tokens: StateFlow<TokenPair?> = state
    override fun currentTokens(): TokenPair? = state.value
    override suspend fun load(): TokenPair? = state.value
    override suspend fun save(pair: TokenPair) {
        state.value = pair
    }
    override suspend fun clear() {
        state.value = null
    }
}

class TokenRefreshAuthenticatorTest {
    private lateinit var server: MockWebServer
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = false }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun concurrent401ResponsesTriggerSingleRefreshAndReplayAll() {
        val refreshCalls = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/v1/mobile/session/refresh" -> {
                    val callNum = refreshCalls.incrementAndGet()
                    Thread.sleep(80)
                    MockResponse().setResponseCode(200).setBody(
                        """{"accessToken":"new-access-$callNum","accessExpiresAt":"2026-12-16T00:00:00.000Z","refreshToken":"new-refresh-$callNum","refreshExpiresAt":"2027-01-15T00:00:00.000Z"}""",
                    )
                }
                "/v1/me" -> {
                    val auth = request.getHeader("Authorization")
                    if (auth == "Bearer new-access-1") {
                        MockResponse().setResponseCode(200).setBody("""{"id":"user-1"}""")
                    } else {
                        MockResponse().setResponseCode(401).setBody("""{"error":{"code":"UNAUTHENTICATED","message":"expired"}}""")
                    }
                }
                else -> MockResponse().setResponseCode(404)
            }
        }

        val origin = server.url("/").toString().trimEnd('/')
        val vault = FakeTokenVault(
            TokenPair("old-access", "2026-12-15T00:00:00.000Z", "old-refresh", "2027-01-14T00:00:00.000Z"),
        )
        val sessionManager = SessionManager()
        val unauthClient = OkHttpClient()
        val authenticator = TokenRefreshAuthenticator(
            appConfig = AppConfig(origin, selfServiceEnabled = true, isDebug = true),
            refreshClient = unauthClient,
            tokenVault = vault,
            sessionManager = sessionManager,
            json = json,
        )
        val client = OkHttpClient.Builder()
            .addInterceptor(BearerAuthInterceptor(vault))
            .authenticator(authenticator)
            .build()

        val pool = Executors.newFixedThreadPool(5)
        val futures = (1..5).map {
            pool.submit(
                Callable {
                    client.newCall(Request.Builder().url("$origin/v1/me").build()).execute().use { it.code }
                },
            )
        }
        val codes = futures.map { it.get() }
        pool.shutdown()

        assertEquals(listOf(200, 200, 200, 200, 200), codes)
        assertEquals("Concurrent 401s must serialize into exactly one refresh call", 1, refreshCalls.get())
        assertEquals("new-access-1", vault.currentTokens()?.accessToken)
        assertEquals("new-refresh-1", vault.currentTokens()?.refreshToken)
    }

    @Test
    fun refreshTokenReusedClearsVaultAndMarksUnauthorized() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/v1/mobile/session/refresh" -> MockResponse()
                    .setResponseCode(401)
                    .setBody("""{"error":{"code":"TOKEN_REUSED","message":"登录状态异常，请重新登录"}}""")
                else -> MockResponse()
                    .setResponseCode(401)
                    .setBody("""{"error":{"code":"UNAUTHENTICATED","message":"expired"}}""")
            }
        }

        val origin = server.url("/").toString().trimEnd('/')
        val vault = FakeTokenVault(
            TokenPair("old-access", "2026-12-15T00:00:00.000Z", "replayed-refresh", "2027-01-14T00:00:00.000Z"),
        )
        val sessionManager = SessionManager()
        val client = OkHttpClient.Builder()
            .addInterceptor(BearerAuthInterceptor(vault))
            .authenticator(
                TokenRefreshAuthenticator(
                    appConfig = AppConfig(origin, selfServiceEnabled = false, isDebug = true),
                    refreshClient = OkHttpClient(),
                    tokenVault = vault,
                    sessionManager = sessionManager,
                    json = json,
                ),
            )
            .build()

        val code = client.newCall(Request.Builder().url("$origin/v1/me").build()).execute().use { it.code }
        assertEquals(401, code)
        assertNull(vault.currentTokens())
        val state = sessionManager.state.value
        assertTrue(state is SessionState.Unauthenticated && state.error == "登录状态异常，请重新登录")
    }

    @Test
    fun refresh503PreservesStoredTokens() {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/v1/mobile/session/refresh" -> MockResponse().setResponseCode(503)
                else -> MockResponse().setResponseCode(401)
            }
        }

        val origin = server.url("/").toString().trimEnd('/')
        val initial = TokenPair("old-access", "2026-12-15T00:00:00.000Z", "valid-refresh", "2027-01-14T00:00:00.000Z")
        val vault = FakeTokenVault(initial)
        val sessionManager = SessionManager()
        val client = OkHttpClient.Builder()
            .addInterceptor(BearerAuthInterceptor(vault))
            .authenticator(
                TokenRefreshAuthenticator(
                    appConfig = AppConfig(origin, selfServiceEnabled = false, isDebug = true),
                    refreshClient = OkHttpClient(),
                    tokenVault = vault,
                    sessionManager = sessionManager,
                    json = json,
                ),
            )
            .build()

        val code = client.newCall(Request.Builder().url("$origin/v1/me").build()).execute().use { it.code }
        assertEquals(401, code)
        assertEquals("Transient 503 must not wipe tokens", initial, vault.currentTokens())
    }
}
