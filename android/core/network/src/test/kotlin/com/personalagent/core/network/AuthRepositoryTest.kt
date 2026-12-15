package com.personalagent.core.network

import com.personalagent.core.auth.SessionManager
import com.personalagent.core.auth.TokenVault
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.LoginOutcome
import com.personalagent.core.model.SelfServicePurpose
import com.personalagent.core.model.SessionState
import com.personalagent.core.model.TokenPair
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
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
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory

private class InMemoryVault : TokenVault {
    private val state = MutableStateFlow<TokenPair?>(null)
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

class AuthRepositoryTest {
    private lateinit var server: MockWebServer
    private lateinit var vault: InMemoryVault
    private lateinit var sessionManager: SessionManager
    private lateinit var repository: AuthRepository
    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = false; explicitNulls = false }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val origin = server.url("/").toString().trimEnd('/')
        val config = AppConfig(origin, selfServiceEnabled = true, isDebug = true)
        vault = InMemoryVault()
        sessionManager = SessionManager()
        val mediaType = "application/json; charset=utf-8".toMediaType()
        val unauthClient = OkHttpClient()
        val authClient = OkHttpClient.Builder()
            .addInterceptor(BearerAuthInterceptor(vault))
            .build()
        val publicApi = Retrofit.Builder()
            .baseUrl(config.retrofitBaseUrl)
            .client(unauthClient)
            .addConverterFactory(json.asConverterFactory(mediaType))
            .build()
            .create(PublicAuthApi::class.java)
        val authedApi = Retrofit.Builder()
            .baseUrl(config.retrofitBaseUrl)
            .client(authClient)
            .addConverterFactory(json.asConverterFactory(mediaType))
            .build()
            .create(AuthenticatedAuthApi::class.java)
        repository = AuthRepository(config, publicApi, authedApi, vault, sessionManager)
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun adminLoginReturnsRedirectWithoutPersistingTokens() = runTest {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/v1/mobile/session/login" -> MockResponse().setResponseCode(200)
                    .setBody("""{"path":"/admin/accounts"}""")
                else -> MockResponse().setResponseCode(404)
            }
        }

        val outcome = repository.login("owner", "StrongPass123!", "123456", "cid").getOrThrow()
        assertTrue(outcome is LoginOutcome.AdminRedirect)
        outcome as LoginOutcome.AdminRedirect
        assertEquals("/admin/accounts", outcome.adminPath)
        assertTrue(outcome.webUrl.endsWith("/admin/accounts"))
        assertNull("Admin redirect must never save tokens", vault.currentTokens())
    }

    @Test
    fun userLoginSavesTokensAndAuthenticatesSession() = runTest {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.path) {
                "/v1/mobile/session/login" -> MockResponse().setResponseCode(200).setBody(
                    """{"accessToken":"acc-1","accessExpiresAt":"2026-12-16T00:00:00.000Z","refreshToken":"ref-1","refreshExpiresAt":"2027-01-15T00:00:00.000Z","path":"/"}""",
                )
                "/v1/me" -> {
                    if (request.getHeader("Authorization") == "Bearer acc-1") {
                        MockResponse().setResponseCode(200).setBody("""{"id":"acct-42"}""")
                    } else {
                        MockResponse().setResponseCode(401)
                    }
                }
                else -> MockResponse().setResponseCode(404)
            }
        }

        val outcome = repository.login("alice", "StrongPass123!", "123456", "cid").getOrThrow()
        assertEquals(LoginOutcome.Authenticated("acct-42"), outcome)
        assertEquals("acc-1", vault.currentTokens()?.accessToken)
        assertEquals(SessionState.Authenticated("acct-42"), sessionManager.state.value)
    }

    @Test
    fun sendVerificationCodePropagates429RetryAfter() = runTest {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                MockResponse()
                    .setResponseCode(429)
                    .addHeader("Retry-After", "52")
                    .setBody("""{"error":{"code":"CODE_RATE_LIMITED","message":"操作过于频繁，请稍后重试"}}""")
        }

        val result = repository.sendVerificationCode(SelfServicePurpose.REGISTER, "a@example.com")
        val error = result.exceptionOrNull() as? ApiException
        assertEquals(429, error?.status)
        assertEquals(52, error?.retryAfterSeconds)
    }
}
