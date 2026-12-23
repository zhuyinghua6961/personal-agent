package com.personalagent.core.network

import com.personalagent.core.model.AppConfig
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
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
    private lateinit var workspaceApi: WorkspaceApi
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
        workspaceApi = retrofit.create(WorkspaceApi::class.java)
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
    fun cloudProjectMoveSendsAnExplicitNullAndSearchKeepsItsScope() = runTest {
        server.enqueue(MockResponse().setResponseCode(200).setBody(
            """{"id":"session","title":"项目记录","updatedAt":"2026-12-23T00:00:00Z","projectReferenceEnabled":false}""",
        ))
        val result = workspaceApi.changeProject("session", buildJsonObject {
            put("expectedProjectId", "previous")
            put("projectId", JsonNull)
        })
        assertEquals(null, result.projectId)
        assertEquals(false, result.projectReferenceEnabled)
        val move = server.takeRequest()
        assertEquals("PUT", move.method)
        assertEquals("/v1/conversations/session/project", move.path)
        assertTrue(move.body.readUtf8().contains("\"projectId\":null"))

        server.enqueue(MockResponse().setResponseCode(200).setBody(
            """{"items":[{"type":"message","conversationId":"session","conversationTitle":"项目记录","projectName":"客户","messageId":"source","snippet":"预算"}],"nextCursor":null}""",
        ))
        val page = workspaceApi.searchCloudHistory("预算", "target", null)
        assertEquals("source", page.items.single().messageId)
        assertEquals("target", server.takeRequest().requestUrl?.queryParameter("projectId"))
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
