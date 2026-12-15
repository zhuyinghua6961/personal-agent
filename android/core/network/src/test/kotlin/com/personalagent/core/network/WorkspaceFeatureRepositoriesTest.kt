package com.personalagent.core.network

import com.personalagent.core.model.AppConfig
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory
import java.io.ByteArrayInputStream

class WorkspaceFeatureRepositoriesTest {
    private lateinit var server: MockWebServer
    private lateinit var billingRepo: BillingRepository
    private lateinit var profileRepo: ProfileAndImRepository

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val json = Json {
            ignoreUnknownKeys = true
            encodeDefaults = false
            explicitNulls = false
        }
        val origin = server.url("/").toString().trimEnd('/')
        val client = OkHttpClient.Builder().build()
        val retrofit = Retrofit.Builder()
            .baseUrl("$origin/")
            .client(client)
            .addConverterFactory(json.asConverterFactory("application/json; charset=utf-8".toMediaType()))
            .build()
        billingRepo = BillingRepository(retrofit.create(BillingApi::class.java))
        profileRepo = ProfileAndImRepository(
            appConfig = AppConfig(apiBaseUrl = origin, selfServiceEnabled = true, isDebug = false),
            api = retrofit.create(ProfileAndImApi::class.java),
            uploadClient = client,
            json = json,
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun billingWalletPreservesFixedPointStringsVerbatim() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"currency":"CNY","available":"123.456789","reserved":"0.000100","expiring":"10.00"}""",
            ),
        )
        val wallet = billingRepo.getWallet().getOrThrow()
        assertEquals("CNY", wallet.currency)
        assertEquals("123.456789", wallet.available)
        assertEquals("0.000100", wallet.reserved)
        assertEquals("10.00", wallet.expiring)
    }

    @Test
    fun profileResolvesRelativeAvatarUrlAndUploadsWithPut() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"nickname":"小助手","avatarUrl":"/v1/profile/avatar?v=42"}""",
            ),
        )
        val updated = profileRepo.uploadAvatar(
            fileName = "face.png",
            contentType = "image/png",
            contentLength = 4L,
            openStream = { ByteArrayInputStream(byteArrayOf(1, 2, 3, 4)) },
        ).getOrThrow()

        val req = server.takeRequest()
        assertEquals("PUT", req.method)
        assertEquals("/v1/profile/avatar", req.path)
        assertTrue(updated.avatarUrl.endsWith("/v1/profile/avatar?v=42"))
        assertTrue(updated.avatarUrl.startsWith("http://"))
    }
}
