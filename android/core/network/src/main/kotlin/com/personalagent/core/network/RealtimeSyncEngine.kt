package com.personalagent.core.network

import com.personalagent.core.model.AppConfig
import com.personalagent.core.model.ConversationSyncReducer
import com.personalagent.core.model.MessageDeltaEvent
import com.personalagent.core.model.ParsedSyncEvent
import com.personalagent.core.model.SseErrorPayload
import com.personalagent.core.model.SseEventType
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import javax.inject.Inject
import javax.inject.Singleton
import kotlin.random.Random

enum class SyncConnectionState(val label: String) {
    SYNCING("正在同步…"),
    CONNECTED("实时同步"),
    RECONNECTING("正在重连…"),
    STOPPED("同步已停止"),
}

data class SyncedEventFrame(
    val id: String,
    val event: ParsedSyncEvent,
)

@Singleton
class RealtimeSyncEngine @Inject constructor(
    private val appConfig: AppConfig,
    @SseClient private val sseClient: OkHttpClient,
    private val json: Json,
) {
    private val _connectionState = MutableStateFlow(SyncConnectionState.SYNCING)
    val connectionState: StateFlow<SyncConnectionState> = _connectionState.asStateFlow()

    private val _fatalError = MutableStateFlow<String?>(null)
    val fatalError: StateFlow<String?> = _fatalError.asStateFlow()

    private val controlMutex = Mutex()

    private var scope: CoroutineScope? = null
    private var runnerJob: Job? = null
    private var backgroundGraceJob: Job? = null
    private var activeSource: EventSource? = null
    private var cursor: String? = null
    private var foreground: Boolean = true
    private var online: Boolean = true
    private var pausedForBackground: Boolean = false
    private var started: Boolean = false

    private var snapshotLoader: (suspend () -> String)? = null
    private var frameHandler: (suspend (SyncedEventFrame) -> Unit)? = null
    private var cursorExpiredHandler: (suspend () -> Unit)? = null

    fun start(
        scope: CoroutineScope,
        loadSnapshotAndCursor: suspend () -> String,
        onEvent: suspend (SyncedEventFrame) -> Unit,
        onCursorExpired: (suspend () -> Unit)? = null,
    ) {
        this.scope = scope
        this.snapshotLoader = loadSnapshotAndCursor
        this.frameHandler = onEvent
        this.cursorExpiredHandler = onCursorExpired
        this.started = true
        this.pausedForBackground = false
        this.cursor = null
        this._fatalError.value = null
        restartLoop()
    }

    fun requestResync() {
        if (!started) return
        cursor = null
        restartLoop()
    }

    fun stop() {
        started = false
        backgroundGraceJob?.cancel()
        backgroundGraceJob = null
        runnerJob?.cancel()
        runnerJob = null
        activeSource?.cancel()
        activeSource = null
        cursor = null
        _connectionState.value = SyncConnectionState.STOPPED
    }

    fun setForeground(isForeground: Boolean) {
        if (foreground == isForeground) return
        foreground = isForeground
        if (!started) return
        val activeScope = scope ?: return
        if (isForeground) {
            backgroundGraceJob?.cancel()
            backgroundGraceJob = null
            if (pausedForBackground) {
                pausedForBackground = false
                restartLoop()
            }
        } else {
            backgroundGraceJob?.cancel()
            backgroundGraceJob = activeScope.launch {
                delay(BACKGROUND_GRACE_MS)
                if (!foreground && started) {
                    pausedForBackground = true
                    runnerJob?.cancel()
                    runnerJob = null
                    activeSource?.cancel()
                    activeSource = null
                    _connectionState.value = SyncConnectionState.RECONNECTING
                }
            }
        }
    }

    fun setOnline(isOnline: Boolean) {
        if (online == isOnline) return
        online = isOnline
        if (!started) return
        if (isOnline && !pausedForBackground) {
            restartLoop()
        } else if (!isOnline) {
            runnerJob?.cancel()
            runnerJob = null
            activeSource?.cancel()
            activeSource = null
            _connectionState.value = SyncConnectionState.RECONNECTING
        }
    }

    private fun restartLoop() {
        val activeScope = scope ?: return
        if (!started || pausedForBackground || !online) return
        runnerJob?.cancel()
        activeSource?.cancel()
        activeSource = null
        runnerJob = activeScope.launch {
            runSyncLoop()
        }
    }

    private suspend fun runSyncLoop() {
        var backoffMs = INITIAL_BACKOFF_MS
        var pendingCursorExpired = false
        while (scope?.isActive == true && started && !pausedForBackground && online) {
            _connectionState.value = SyncConnectionState.SYNCING
            try {
                if (cursor == null) {
                    val loader = snapshotLoader ?: return
                    cursor = loader()
                    if (pendingCursorExpired) {
                        pendingCursorExpired = false
                        cursorExpiredHandler?.invoke()
                    }
                }
                val activeCursor = cursor ?: "0"
                val outcome = openStream(activeCursor)
                when (outcome) {
                    StreamOutcome.CursorExpired -> {
                        cursor = null
                        pendingCursorExpired = true
                        backoffMs = INITIAL_BACKOFF_MS
                    }
                    is StreamOutcome.Fatal -> {
                        _fatalError.value = outcome.message
                        _connectionState.value = SyncConnectionState.STOPPED
                        return
                    }
                    StreamOutcome.ConnectedThenClosed -> {
                        backoffMs = INITIAL_BACKOFF_MS
                    }
                    StreamOutcome.TransientFailure -> {
                        // Escalate backoff on repeated failures.
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                val apiErr = ApiErrorParser.fromThrowable(e)
                when {
                    apiErr.status == 410 -> {
                        cursor = null
                        pendingCursorExpired = true
                        backoffMs = INITIAL_BACKOFF_MS
                    }
                    apiErr.status in setOf(401, 403, 404) -> {
                        _fatalError.value = apiErr.message
                        _connectionState.value = SyncConnectionState.STOPPED
                        return
                    }
                }
            }

            if (!started || pausedForBackground || !online) return
            _connectionState.value = SyncConnectionState.RECONNECTING
            val jitter = Random.nextLong(0, (backoffMs / 4).coerceAtLeast(1))
            delay(backoffMs + jitter)
            backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
        }
    }

    private suspend fun openStream(afterCursor: String): StreamOutcome {
        val finished = CompletableDeferred<StreamOutcome>()
        val channel = Channel<SyncedEventFrame>(Channel.UNLIMITED)
        var opened = false

        val activeScope = scope ?: return StreamOutcome.TransientFailure
        val consumerJob = activeScope.launch {
            consumeInOrderWithDeltaCoalescing(channel)
        }

        val request = Request.Builder()
            .url("${appConfig.normalizedOrigin}/v1/events?after=$afterCursor")
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-store")
            .build()

        val factory = EventSources.createFactory(sseClient)
        val source = factory.newEventSource(
            request,
            object : EventSourceListener() {
                override fun onOpen(eventSource: EventSource, response: Response) {
                    opened = true
                    _connectionState.value = SyncConnectionState.CONNECTED
                    _fatalError.value = null
                }

                override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                    val eventName = type ?: "message"
                    if (eventName == SseEventType.ERROR.wireName) {
                        val payload = runCatching { json.decodeFromString<SseErrorPayload>(data) }.getOrNull()
                        val outcome = if (payload?.code == "CURSOR_EXPIRED") {
                            StreamOutcome.CursorExpired
                        } else {
                            StreamOutcome.TransientFailure
                        }
                        channel.close()
                        eventSource.cancel()
                        finished.complete(outcome)
                        return
                    }

                    val eventId = id?.takeIf { it.isNotBlank() } ?: return
                    val currentCursor = cursor ?: afterCursor
                    if (ConversationSyncReducer.compareEventId(eventId, currentCursor) <= 0) return
                    cursor = eventId

                    val parsedType = SseEventType.fromWireName(eventName) ?: return
                    val parsedEvent = ConversationSyncReducer.parse(parsedType, data) ?: return
                    channel.trySend(SyncedEventFrame(eventId, parsedEvent))
                }

                override fun onClosed(eventSource: EventSource) {
                    channel.close()
                    finished.complete(if (opened) StreamOutcome.ConnectedThenClosed else StreamOutcome.TransientFailure)
                }

                override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                    channel.close()
                    val code = response?.code ?: 0
                    val outcome = when {
                        code == 410 -> StreamOutcome.CursorExpired
                        code in setOf(401, 403, 404) -> {
                            val raw = runCatching { response?.body?.string() }.getOrNull()
                            val apiErr = ApiErrorParser.parseHttpError(code, raw, response?.headers)
                            StreamOutcome.Fatal(apiErr.message)
                        }
                        opened -> StreamOutcome.ConnectedThenClosed
                        else -> StreamOutcome.TransientFailure
                    }
                    finished.complete(outcome)
                }
            },
        )
        controlMutex.withLock {
            activeSource = source
        }
        return try {
            val outcome = finished.await()
            consumerJob.join()
            outcome
        } catch (e: CancellationException) {
            source.cancel()
            channel.close()
            consumerJob.cancel()
            throw e
        } finally {
            controlMutex.withLock {
                if (activeSource === source) activeSource = null
            }
        }
    }

    /**
     * Preserves strict FIFO event order while coalescing back-to-back message.delta frames
     * for the same assistant message within DELTA_COALESCE_MS to keep Compose smooth at 60fps.
     */
    private suspend fun consumeInOrderWithDeltaCoalescing(channel: Channel<SyncedEventFrame>) {
        val emit = frameHandler ?: return
        var pendingId = ""
        var pendingDelta: MessageDeltaEvent? = null

        suspend fun flushPending() {
            val delta = pendingDelta ?: return
            val id = pendingId
            pendingDelta = null
            pendingId = ""
            emit(SyncedEventFrame(id, ParsedSyncEvent.MessageDelta(delta)))
        }

        while (true) {
            val received = if (pendingDelta != null) {
                val next = withTimeoutOrNull(DELTA_COALESCE_MS) { channel.receiveCatching() }
                if (next == null) {
                    flushPending()
                    continue
                }
                next
            } else {
                channel.receiveCatching()
            }

            if (received.isClosed) {
                flushPending()
                return
            }
            val frame = received.getOrNull() ?: continue
            val event = frame.event
            if (event is ParsedSyncEvent.MessageDelta) {
                val incoming = event.data
                val existing = pendingDelta
                if (existing != null &&
                    existing.conversationId == incoming.conversationId &&
                    existing.assistantMessageId == incoming.assistantMessageId &&
                    existing.answerCallId == incoming.answerCallId
                ) {
                    pendingDelta = existing.copy(text = existing.text + incoming.text)
                    pendingId = frame.id
                } else {
                    flushPending()
                    pendingDelta = incoming
                    pendingId = frame.id
                }
            } else {
                flushPending()
                emit(frame)
            }
        }
    }

    private sealed interface StreamOutcome {
        data object CursorExpired : StreamOutcome
        data object ConnectedThenClosed : StreamOutcome
        data object TransientFailure : StreamOutcome
        data class Fatal(val message: String) : StreamOutcome
    }

    private companion object {
        const val INITIAL_BACKOFF_MS = 700L
        const val MAX_BACKOFF_MS = 30_000L
        const val DELTA_COALESCE_MS = 40L
        const val BACKGROUND_GRACE_MS = 15_000L
    }
}
