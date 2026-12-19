package com.personalagent.core.network

import com.personalagent.core.model.ApiException
import com.personalagent.core.model.SaveMcpConnectionRequest
import com.personalagent.core.model.TestMcpConnectionRequest
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import retrofit2.Retrofit
import retrofit2.converter.kotlinx.serialization.asConverterFactory

class McpRepositoryTest {
    private lateinit var server: MockWebServer
    private lateinit var repo: McpRepository
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
        explicitNulls = false
    }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        val origin = server.url("/").toString().trimEnd('/')
        val retrofit = Retrofit.Builder()
            .baseUrl("$origin/")
            .client(OkHttpClient.Builder().build())
            .addConverterFactory(json.asConverterFactory("application/json; charset=utf-8".toMediaType()))
            .build()
        repo = McpRepository(retrofit.create(McpApi::class.java))
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun listsCreatesTestsSavesAndDeletesConnectionsWithWireContract() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"available":true,"github":true,"items":[{"id":"conn-1","revision":2,"name":"GitHub","endpoint":"https://api.githubcopilot.com/mcp/readonly","template":"github","enabled":true,"automatic":true,"hasToken":true,"tools":[{"name":"search_issues","title":"查询 Issue"}]}]}""",
            ),
        )
        val settings = repo.listConnections().getOrThrow()
        assertTrue(settings.available)
        assertTrue(settings.github)
        assertEquals(1, settings.items.size)
        assertEquals("/v1/mcp/connections", server.takeRequest().path)

        server.enqueue(MockResponse().setResponseCode(201).setBody("""{"id":"conn-new","revision":1}"""))
        val created = repo.createConnection().getOrThrow()
        assertEquals("conn-new", created.id)
        val createReq = server.takeRequest()
        assertEquals("POST", createReq.method)
        assertEquals("/v1/mcp/connections", createReq.path)
        assertEquals("{}", createReq.body.readUtf8())

        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"candidateId":"cand-9","tools":[{"name":"lookup","title":"查订单","description":"按单号查物流"}]}""",
            ),
        )
        val tested = repo.testConnection(
            "conn-new",
            TestMcpConnectionRequest(
                name = "订单中心",
                endpoint = "https://orders.example.com/mcp",
                template = "",
                revision = 1L,
                token = "",
            ),
        ).getOrThrow()
        assertEquals("cand-9", tested.candidateId)
        assertEquals(1, tested.tools.size)
        val testReq = server.takeRequest()
        assertEquals("POST", testReq.method)
        assertEquals("/v1/mcp/connections/conn-new/test", testReq.path)
        val testBody = json.parseToJsonElement(testReq.body.readUtf8()).jsonObject
        assertTrue(testBody.containsKey("token"))
        assertEquals("", testBody["token"]?.jsonPrimitive?.content)

        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"id":"conn-new","revision":2,"name":"订单中心","endpoint":"https://orders.example.com/mcp","enabled":false,"automatic":false,"hasToken":false,"tools":[]}""",
            ),
        )
        val saved = repo.saveConnection(
            "conn-new",
            SaveMcpConnectionRequest(revision = 1L, enabled = false, automatic = false),
        ).getOrThrow()
        assertFalse(saved.enabled)
        val saveReq = server.takeRequest()
        assertEquals("PUT", saveReq.method)
        assertEquals("/v1/mcp/connections/conn-new", saveReq.path)
        val saveBody = json.parseToJsonElement(saveReq.body.readUtf8()).jsonObject
        assertEquals("false", saveBody["enabled"]?.jsonPrimitive?.content)
        assertEquals("false", saveBody["automatic"]?.jsonPrimitive?.content)

        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"deleted":true}"""))
        repo.deleteConnection("conn-new").getOrThrow()
        val deleteReq = server.takeRequest()
        assertEquals("DELETE", deleteReq.method)
        assertEquals("/v1/mcp/connections/conn-new", deleteReq.path)
    }

    @Test
    fun readsConfirmationCallsAndMapsStaleError() = runTest {
        server.enqueue(
            MockResponse().setResponseCode(200).setBody(
                """{"calls":[{"name":"订单中心","tool":"查订单","target":"orders.example.com","arguments":{"orderId":"10482"}}]}""",
            ),
        )
        val confirmation = repo.getConfirmation("conv-1", "turn-1").getOrThrow()
        assertEquals(1, confirmation.calls.size)
        assertEquals("orders.example.com", confirmation.calls[0].target)
        assertEquals("10482", confirmation.calls[0].arguments["orderId"]?.jsonPrimitive?.content)
        assertEquals("/v1/conversations/conv-1/turns/turn-1/mcp-confirmation", server.takeRequest().path)

        server.enqueue(
            MockResponse().setResponseCode(409).setBody(
                """{"error":{"code":"MCP_CONFIRMATION_STALE","message":"确认已失效，请重新发送问题。"}}""",
            ),
        )
        val err = repo.getConfirmation("conv-1", "turn-1").exceptionOrNull() as ApiException
        assertEquals(409, err.status)
        assertEquals("MCP_CONFIRMATION_STALE", err.code)
        assertEquals("确认已失效，请重新发送问题。", err.message)
    }
}
