package com.personalagent.core.network

import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.ParsedSyncEvent
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.Collections
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class RealtimeSyncEngineTest {
    private lateinit var server: MockWebServer
    private val json = Json { ignoreUnknownKeys = true }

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
    fun coalescesRapidDeltasHandlesBillingAndRecoversFromCursorExpired() = runBlocking {
        val snapshotCalls = AtomicInteger(0)
        val received = Collections.synchronizedList(mutableListOf<SyncedEventFrame>())
        val completedSignal = CompletableDeferred<Unit>()

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val attempt = snapshotCalls.get()
                return if (attempt == 1) {
                    val sse = buildString {
                        append("id: 11\nevent: message.delta\ndata: {\"conversationId\":\"c1\",\"turnId\":\"t1\",\"assistantMessageId\":\"a1\",\"text\":\"Hel\"}\n\n")
                        append("id: 12\nevent: message.delta\ndata: {\"conversationId\":\"c1\",\"turnId\":\"t1\",\"assistantMessageId\":\"a1\",\"text\":\"lo\"}\n\n")
                        append("id: 13\nevent: billing.updated\ndata: {\"id\":\"bill-1\",\"turnId\":\"t1\"}\n\n")
                        append("event: error\ndata: {\"code\":\"CURSOR_EXPIRED\",\"message\":\"expired\"}\n\n")
                    }
                    MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBody(sse)
                } else {
                    val sse = "id: 21\nevent: turn.completed\ndata: {\"conversationId\":\"c1\",\"turnId\":\"t1\",\"assistantMessageId\":\"a1\",\"updatedAt\":\"2026-12-15T12:00:00.000Z\",\"content\":\"Hello\"}\n\n"
                    MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBody(sse)
                }
            }
        }

        val origin = server.url("/").toString().trimEnd('/')
        val sseClient = OkHttpClient.Builder().readTimeout(0, TimeUnit.SECONDS).build()
        val engine = RealtimeSyncEngine(AppConfig(origin, selfServiceEnabled = false, isDebug = true), sseClient, json)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        engine.start(
            scope = scope,
            loadSnapshotAndCursor = {
                val n = snapshotCalls.incrementAndGet()
                if (n == 1) "10" else "20"
            },
            onEvent = { frame ->
                received.add(frame)
                if (frame.event is ParsedSyncEvent.TurnCompleted) {
                    completedSignal.complete(Unit)
                }
            },
        )

        withTimeout(5_000) {
            completedSignal.await()
        }
        engine.stop()
        scope.cancel()

        assertTrue("Expected CURSOR_EXPIRED to reload snapshot", snapshotCalls.get() >= 2)
        val deltaText = received
            .mapNotNull { (it.event as? ParsedSyncEvent.MessageDelta)?.data?.text }
            .joinToString("")
        assertEquals("Hello", deltaText)
        assertTrue(received.any { it.event is ParsedSyncEvent.BillingUpdated })
        assertTrue(received.any { it.event is ParsedSyncEvent.TurnCompleted })
    }

    @Test
    fun keepsDeltasWithDifferentAnswerCallIdsSeparateAndReportsCursorExpired() = runBlocking {
        val snapshotCalls = AtomicInteger(0)
        val cursorExpiredCalls = AtomicInteger(0)
        val received = Collections.synchronizedList(mutableListOf<SyncedEventFrame>())
        val completedSignal = CompletableDeferred<Unit>()

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val attempt = snapshotCalls.get()
                return if (attempt == 1) {
                    val sse = buildString {
                        append("id: 31\nevent: message.delta\ndata: {\"conversationId\":\"c1\",\"turnId\":\"t1\",\"assistantMessageId\":\"a1\",\"answerCallId\":\"call-1\",\"text\":\"old\"}\n\n")
                        append("id: 32\nevent: message.delta\ndata: {\"conversationId\":\"c1\",\"turnId\":\"t1\",\"assistantMessageId\":\"a1\",\"answerCallId\":\"call-2\",\"text\":\"new1\"}\n\n")
                        append("id: 33\nevent: message.delta\ndata: {\"conversationId\":\"c1\",\"turnId\":\"t1\",\"assistantMessageId\":\"a1\",\"answerCallId\":\"call-2\",\"text\":\"new2\"}\n\n")
                        append("event: error\ndata: {\"code\":\"CURSOR_EXPIRED\",\"message\":\"expired\"}\n\n")
                    }
                    MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBody(sse)
                } else {
                    val sse = "id: 41\nevent: turn.completed\ndata: {\"conversationId\":\"c1\",\"turnId\":\"t1\",\"assistantMessageId\":\"a1\",\"answerCallId\":\"call-2\",\"updatedAt\":\"2026-12-21T12:00:00.000Z\",\"content\":\"new1new2\"}\n\n"
                    MockResponse()
                        .setResponseCode(200)
                        .setHeader("Content-Type", "text/event-stream")
                        .setBody(sse)
                }
            }
        }

        val origin = server.url("/").toString().trimEnd('/')
        val sseClient = OkHttpClient.Builder().readTimeout(0, TimeUnit.SECONDS).build()
        val engine = RealtimeSyncEngine(AppConfig(origin, selfServiceEnabled = false, isDebug = true), sseClient, json)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        engine.start(
            scope = scope,
            loadSnapshotAndCursor = {
                val n = snapshotCalls.incrementAndGet()
                if (n == 1) "30" else "40"
            },
            onEvent = { frame ->
                received.add(frame)
                if (frame.event is ParsedSyncEvent.TurnCompleted) {
                    completedSignal.complete(Unit)
                }
            },
            onCursorExpired = {
                cursorExpiredCalls.incrementAndGet()
            },
        )

        withTimeout(5_000) {
            completedSignal.await()
        }
        engine.stop()
        scope.cancel()

        val deltas = received.mapNotNull { (it.event as? ParsedSyncEvent.MessageDelta)?.data }
        assertEquals(listOf("call-1" to "old", "call-2" to "new1new2"), deltas.map { it.answerCallId to it.text })
        assertEquals(1, cursorExpiredCalls.get())
    }
}
