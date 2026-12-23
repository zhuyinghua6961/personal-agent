package com.personalagent.core.network

import com.personalagent.core.model.CloudProject
import com.personalagent.core.model.ProjectMemory
import com.personalagent.core.model.ProjectSource
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import com.personalagent.core.model.AgentActivityPage
import com.personalagent.core.model.AgentListPage
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.BillingUpdateEvent
import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.ClarificationReply
import com.personalagent.core.model.ConversationDetail
import com.personalagent.core.model.ConversationSummary
import com.personalagent.core.model.ConversationSyncReducer
import com.personalagent.core.model.EmailActionDraft
import com.personalagent.core.model.EnqueueTurnRequest
import com.personalagent.core.model.ExportRequest
import com.personalagent.core.model.McpConfirmationReply
import com.personalagent.core.model.McpMode
import com.personalagent.core.model.McpSettings
import com.personalagent.core.model.ParsedSyncEvent
import com.personalagent.core.model.Skill
import com.personalagent.core.model.SubmitAgentInstructionRequest
import com.personalagent.core.model.SubmitAgentInstructionResponse
import com.personalagent.core.model.TransformConfirm
import com.personalagent.core.model.UpdateConversationRequest
import com.personalagent.core.model.shouldRefreshAgentConfirmations
import com.personalagent.core.storage.ConversationCache
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.util.TimeZone
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class WorkspaceRepository @Inject constructor(
    private val workspaceApi: WorkspaceApi,
    private val mcpRepository: McpRepository,
    private val syncEngine: RealtimeSyncEngine,
    private val idempotencyKeyGenerator: IdempotencyKeyGenerator,
    private val conversationCache: ConversationCache,
    private val json: Json,
) {
    private val repoScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val _conversations = MutableStateFlow<List<ConversationSummary>>(emptyList())
    val conversations: StateFlow<List<ConversationSummary>> = _conversations.asStateFlow()

    private val _projects = MutableStateFlow<List<CloudProject>>(emptyList())
    val projects = _projects.asStateFlow()
    private val _projectRevision = MutableStateFlow(0)
    val projectRevision = _projectRevision.asStateFlow()

    private val _selectedConversationId = MutableStateFlow("")
    val selectedConversationId: StateFlow<String> = _selectedConversationId.asStateFlow()

    private val _detail = MutableStateFlow<ConversationDetail?>(null)
    val detail: StateFlow<ConversationDetail?> = _detail.asStateFlow()

    private val _detailLoading = MutableStateFlow(false)
    val detailLoading: StateFlow<Boolean> = _detailLoading.asStateFlow()

    private val _detailError = MutableStateFlow<String?>(null)
    val detailError: StateFlow<String?> = _detailError.asStateFlow()

    private val _models = MutableStateFlow<List<ChatModel>>(emptyList())
    val models: StateFlow<List<ChatModel>> = _models.asStateFlow()

    private val _skills = MutableStateFlow<List<Skill>>(emptyList())
    val skills: StateFlow<List<Skill>> = _skills.asStateFlow()

    private val _scheduledTasksEnabled = MutableStateFlow(false)
    val scheduledTasksEnabled: StateFlow<Boolean> = _scheduledTasksEnabled.asStateFlow()

    private val _exportFormats = MutableStateFlow<List<String>>(emptyList())
    val exportFormats: StateFlow<List<String>> = _exportFormats.asStateFlow()

    private val _hasUnreadAnnouncements = MutableStateFlow(false)
    val hasUnreadAnnouncements: StateFlow<Boolean> = _hasUnreadAnnouncements.asStateFlow()

    private val _mcpSettings = MutableStateFlow<McpSettings?>(null)
    val mcpSettings: StateFlow<McpSettings?> = _mcpSettings.asStateFlow()

    private val _billingUpdates = MutableSharedFlow<BillingUpdateEvent>(extraBufferCapacity = 16)
    val billingUpdates: SharedFlow<BillingUpdateEvent> = _billingUpdates.asSharedFlow()

    private val _agentRevision = MutableStateFlow(0)
    val agentRevision: StateFlow<Int> = _agentRevision.asStateFlow()

    private val _agentConfirmationRevision = MutableStateFlow(0)
    val agentConfirmationRevision: StateFlow<Int> = _agentConfirmationRevision.asStateFlow()

    private val _agentGlobalRevision = MutableStateFlow(0)
    val agentGlobalRevision: StateFlow<Int> = _agentGlobalRevision.asStateFlow()

    private val _agentSessionRevisions = MutableStateFlow<Map<String, Int>>(emptyMap())
    val agentSessionRevisions: StateFlow<Map<String, Int>> = _agentSessionRevisions.asStateFlow()

    private val _fileRevision = MutableStateFlow(0)
    val fileRevision: StateFlow<Int> = _fileRevision.asStateFlow()

    private val _billingResyncs = MutableSharedFlow<Int>(extraBufferCapacity = 4)
    val billingResyncs: SharedFlow<Int> = _billingResyncs.asSharedFlow()

    val connectionState: StateFlow<SyncConnectionState> = syncEngine.connectionState
    val syncError: StateFlow<String?> = syncEngine.fatalError

    private var pendingSubmissionBody: String? = null
    private var pendingSubmissionKey: String? = null
    private val detailBufferLock = Any()
    private val inFlightDetailBuffers = mutableMapOf<String, MutableList<SyncedEventFrame>>()

    fun applyEmailDraftUpdate(draft: EmailActionDraft) {
        _detail.update { current ->
            current?.copy(
                messages = current.messages.map { msg ->
                    val skill = msg.skill
                    if (msg.role == "assistant" && skill?.emailDraft?.draftId == draft.draftId) {
                        msg.copy(skill = skill.copy(emailDraft = draft))
                    } else {
                        msg
                    }
                },
            )
        }
    }

    fun startSync() {
        repoScope.launch {
            val cached = conversationCache.readSummaries()
            if (cached.isNotEmpty() && _conversations.value.isEmpty()) {
                _conversations.value = ConversationSyncReducer.sortHistory(cached)
            }
        }
        syncEngine.start(
            scope = repoScope,
            loadSnapshotAndCursor = { loadFullSnapshot() },
            onEvent = { frame -> handleSyncFrame(frame) },
            onCursorExpired = {
                if (_selectedConversationId.value.isNotBlank()) {
                    _fileRevision.update { it + 1 }
                    _agentGlobalRevision.update { it + 1 }
                    _agentRevision.update { it + 1 }
                    _agentConfirmationRevision.update { it + 1 }
                }
                _billingResyncs.tryEmit(1)
            },
        )
        repoScope.launch { refreshModels() }
        repoScope.launch { refreshSkills() }
        repoScope.launch { refreshUnreadAnnouncements() }
        repoScope.launch { refreshMcpSettings() }
    }

    fun stopAndClear() {
        syncEngine.stop()
        _conversations.value = emptyList()
        _projects.value = emptyList()
        _selectedConversationId.value = ""
        _detail.value = null
        _detailLoading.value = false
        _detailError.value = null
        _models.value = emptyList()
        _skills.value = emptyList()
        _scheduledTasksEnabled.value = false
        _exportFormats.value = emptyList()
        _hasUnreadAnnouncements.value = false
        _mcpSettings.value = null
        _agentRevision.value = 0
        _agentConfirmationRevision.value = 0
        _agentGlobalRevision.value = 0
        _agentSessionRevisions.value = emptyMap()
        _fileRevision.value = 0
        pendingSubmissionBody = null
        pendingSubmissionKey = null
        synchronized(detailBufferLock) {
            inFlightDetailBuffers.clear()
        }
        repoScope.launch { conversationCache.clear() }
    }

    fun setForeground(isForeground: Boolean) {
        syncEngine.setForeground(isForeground)
        if (isForeground) {
            repoScope.launch { refreshSkills() }
            repoScope.launch { refreshUnreadAnnouncements() }
            repoScope.launch { refreshMcpSettings() }
        }
    }

    fun setOnline(isOnline: Boolean) {
        syncEngine.setOnline(isOnline)
    }

    fun requestResync() {
        syncEngine.requestResync()
    }

    fun bumpAgentConfirmationRevision() {
        _agentConfirmationRevision.update { it + 1 }
    }

    fun retryDetail() {
        val selected = _selectedConversationId.value
        if (selected.isBlank()) return
        _detailError.value = null
        _detailLoading.value = true
        repoScope.launch {
            reloadSelectedDetail(selected)
        }
    }

    fun selectConversation(id: String) {
        val changed = _selectedConversationId.value != id
        _selectedConversationId.value = id
        if (changed) {
            pendingSubmissionBody = null
            pendingSubmissionKey = null
            _agentSessionRevisions.value = emptyMap()
            synchronized(detailBufferLock) {
                inFlightDetailBuffers.clear()
            }
        }
        if (id.isBlank()) {
            _detail.value = null
            _detailLoading.value = false
            _detailError.value = null
            return
        }
        if (_detail.value?.conversation?.id == id) return
        _detail.value = null
        _detailError.value = null
        _detailLoading.value = true
        repoScope.launch {
            reloadSelectedDetail(id)
        }
    }

    private suspend fun loadFullSnapshot(): String {
        val snapshot = workspaceApi.listConversations()
        _projects.value = snapshot.projects
        _projectRevision.update { it + 1 }
        val sorted = ConversationSyncReducer.sortHistory(snapshot.conversations)
        _conversations.value = sorted
        conversationCache.saveSummaries(sorted)
        _scheduledTasksEnabled.value = snapshot.scheduledTasksEnabled == true
        _exportFormats.value = snapshot.exportFormats.orEmpty()
        val selected = _selectedConversationId.value
        if (selected.isNotBlank()) {
            reloadSelectedDetail(selected)
            _agentGlobalRevision.update { it + 1 }
            _agentRevision.update { it + 1 }
            _agentConfirmationRevision.update { it + 1 }
        }
        return snapshot.lastEventId
    }

    private suspend fun reloadSelectedDetail(conversationId: String) {
        _detailLoading.value = true
        val buffer = mutableListOf<SyncedEventFrame>()
        synchronized(detailBufferLock) {
            inFlightDetailBuffers[conversationId] = buffer
        }
        try {
            runCatching { workspaceApi.conversationDetail(conversationId) }
                .onSuccess { loaded ->
                    var mergedDetail: ConversationDetail? = null
                    var replayedAgentSignal = false
                    synchronized(detailBufferLock) {
                        val isCurrentBuffer = inFlightDetailBuffers[conversationId] === buffer
                        val buffered = if (isCurrentBuffer) {
                            inFlightDetailBuffers.remove(conversationId)
                            buffer.toList()
                        } else {
                            emptyList()
                        }
                        if (_selectedConversationId.value == conversationId) {
                            val merged = ConversationSyncReducer.replayPendingFrames(
                                snapshot = loaded,
                                frames = buffered.map { it.id to it.event },
                            )
                            mergedDetail = merged
                            replayedAgentSignal = buffered.any { frame ->
                                frame.event is ParsedSyncEvent.TurnAgent ||
                                    frame.event is ParsedSyncEvent.TurnAgentConfirmation ||
                                    frame.event is ParsedSyncEvent.TurnAgentInputs
                            }
                            _detail.value = merged
                            _detailError.value = null
                        }
                    }
                    if (replayedAgentSignal || !mergedDetail?.agentInputTurnId.isNullOrBlank()) {
                        _agentConfirmationRevision.update { it + 1 }
                    }
                }
                .onFailure { throwable ->
                    if (_selectedConversationId.value == conversationId) {
                        val err = ApiErrorParser.fromThrowable(throwable, fallbackMessage = "无法加载对话，请重试。")
                        _detailError.value = err.message
                    }
                }
        } finally {
            synchronized(detailBufferLock) {
                if (inFlightDetailBuffers[conversationId] === buffer) {
                    inFlightDetailBuffers.remove(conversationId)
                }
            }
            if (_selectedConversationId.value == conversationId) {
                _detailLoading.value = false
            }
        }
    }

    private suspend fun handleSyncFrame(frame: SyncedEventFrame) {
        val event = frame.event
        if (event == ParsedSyncEvent.ProjectUpdated) {
            projectResult { workspaceApi.listConversations().projects }
                .onSuccess { _projects.value = it; _projectRevision.update { prior -> prior + 1 } }
                .onFailure { syncEngine.requestResync() }
            return
        }
        if (event is ParsedSyncEvent.BillingUpdated) {
            _billingUpdates.tryEmit(event.data)
            synchronized(detailBufferLock) {
                val selected = _selectedConversationId.value
                if (selected.isNotBlank()) {
                    inFlightDetailBuffers[selected]?.add(frame)
                }
                _detail.update { current -> ConversationSyncReducer.applyBillingUpdate(current, event.data) }
            }
            return
        }
        var updatedList: List<ConversationSummary>? = null
        _conversations.update { current ->
            val next = ConversationSyncReducer.applyToList(current, event)
            if (next !== current) updatedList = next
            next
        }
        updatedList?.let { conversationCache.saveSummaries(it) }
        if (event is ParsedSyncEvent.TaskResultAdded && event.data.conversationId == _selectedConversationId.value) {
            reloadSelectedDetail(event.data.conversationId)
            return
        }
        val selectedId = _selectedConversationId.value
        when (event) {
            is ParsedSyncEvent.TurnAgent -> {
                if (event.data.conversationId == selectedId) {
                    val sid = event.data.agent?.sessionId?.takeIf { it.isNotBlank() }
                    if (sid != null) {
                        _agentSessionRevisions.update { current ->
                            current + (sid to ((current[sid] ?: 0) + 1))
                        }
                    } else {
                        _agentGlobalRevision.update { it + 1 }
                    }
                    _agentRevision.update { it + 1 }
                    if (shouldRefreshAgentConfirmations(event.data.activity, event.data.agent?.status)) {
                        _agentConfirmationRevision.update { it + 1 }
                    }
                }
            }
            is ParsedSyncEvent.TurnAgentConfirmation -> {
                if (event.data.conversationId == selectedId) {
                    _agentGlobalRevision.update { it + 1 }
                    _agentRevision.update { it + 1 }
                    _agentConfirmationRevision.update { it + 1 }
                }
            }
            is ParsedSyncEvent.TurnAgentInputs -> {
                if (event.data.conversationId == selectedId) {
                    _agentConfirmationRevision.update { it + 1 }
                }
            }
            is ParsedSyncEvent.ConversationFilesChanged -> {
                if (event.data.conversationId == selectedId) {
                    _fileRevision.update { it + 1 }
                    _agentGlobalRevision.update { it + 1 }
                    _agentRevision.update { it + 1 }
                }
            }
            is ParsedSyncEvent.TurnCompleted -> {
                if (event.data.conversationId == selectedId && !event.data.skill?.savedAttachments.isNullOrEmpty()) {
                    _fileRevision.update { it + 1 }
                }
            }
            else -> Unit
        }
        synchronized(detailBufferLock) {
            if (selectedId.isNotBlank()) {
                inFlightDetailBuffers[selectedId]?.add(frame)
            }
            _detail.update { current -> ConversationSyncReducer.applyToDetail(current, frame.id, event) }
        }
    }

    suspend fun refreshModels(): Result<List<ChatModel>> = runCatching {
        val result = workspaceApi.listModels().models
        _models.value = result
        result
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载模型目录，请重试。") }

    suspend fun refreshSkills(): Result<List<Skill>> = runCatching {
        val result = workspaceApi.listSkills().skills
        _skills.value = result
        result
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载技能列表。") }

    suspend fun refreshUnreadAnnouncements() {
        runCatching { workspaceApi.listAnnouncements() }
            .onSuccess { page ->
                _hasUnreadAnnouncements.value = page.items.any { it.readAt == null }
            }
    }

    fun setHasUnreadAnnouncements(hasUnread: Boolean) {
        _hasUnreadAnnouncements.value = hasUnread
    }

    suspend fun refreshMcpSettings(): Result<McpSettings> =
        mcpRepository.listConnections().onSuccess { settings ->
            _mcpSettings.value = settings
        }

    fun updateMcpSettings(settings: McpSettings) {
        _mcpSettings.value = settings
    }

    suspend fun enqueueTurn(
        conversationId: String,
        content: String?,
        model: ChatModel,
        thinkingMode: String?,
        thinkingEffort: String?,
        attachmentIds: List<String> = emptyList(),
        retryOf: String? = null,
        followUpFromMessageId: String? = null,
        exportRequest: ExportRequest? = null,
        skillId: String? = null,
        clarificationReply: ClarificationReply? = null,
        transformConfirm: TransformConfirm? = null,
        mcpMode: String? = null,
        mcpConnectionIds: List<String>? = null,
        mcpConfirmationReply: McpConfirmationReply? = null,
        projectId: String? = null,
    ): Result<String?> {
        val allowMcpSelection = clarificationReply == null &&
            transformConfirm == null &&
            mcpConfirmationReply == null &&
            !mcpMode.isNullOrBlank()
        val effectiveMcpMode = if (allowMcpSelection) mcpMode else null
        val effectiveMcpIds = if (effectiveMcpMode == McpMode.MANUAL.wireName) {
            mcpConnectionIds?.takeIf { it.isNotEmpty() }
        } else {
            null
        }
        val request = EnqueueTurnRequest(
            content = content?.takeIf { it.isNotEmpty() },
            modelId = model.id,
            billingQuoteVersion = model.billingQuote?.version,
            skillId = skillId,
            export = exportRequest,
            clarificationReply = clarificationReply,
            transformConfirm = transformConfirm,
            thinkingMode = thinkingMode?.takeIf { it != "default" },
            thinkingEffort = thinkingEffort?.takeIf { it.isNotBlank() },
            attachmentIds = attachmentIds,
            retryOf = retryOf,
            followUpFromMessageId = followUpFromMessageId,
            mcpMode = effectiveMcpMode,
            mcpConnectionIds = effectiveMcpIds,
            mcpConfirmationReply = mcpConfirmationReply,
            timeZone = TimeZone.getDefault().id,
            projectId = projectId.takeIf { conversationId.isBlank() },
        )
        val encoded = json.encodeToString(request)
        val key = if (pendingSubmissionBody == encoded && pendingSubmissionKey != null) {
            pendingSubmissionKey!!
        } else {
            idempotencyKeyGenerator.next().also {
                pendingSubmissionBody = encoded
                pendingSubmissionKey = it
            }
        }

        return runCatching {
            val response = if (conversationId.isBlank()) {
                workspaceApi.createConversation(key, request)
            } else {
                workspaceApi.enqueueTurn(conversationId, key, request)
            }
            pendingSubmissionBody = null
            pendingSubmissionKey = null
            val createdId = response.id
            if (conversationId.isBlank() && !createdId.isNullOrBlank()) {
                selectConversation(createdId)
            }
            createdId
        }.recoverCatching { throwable ->
            val err = ApiErrorParser.fromThrowable(
                throwable = throwable,
                fallbackMessage = "发送未获确认，请重试。",
                networkMessage = "发送未获确认，请重试。",
            )
            if (err.code == "MODEL_NOT_FOUND" || err.isPriceChanged) {
                refreshModels()
            }
            if (err.code == "SKILL_NOT_INSTALLED" || err.code == "SKILL_DISABLED") {
                refreshSkills()
            }
            if (err.code == "MCP_CONNECTION_CHANGED" || err.code == "MCP_UNAVAILABLE") {
                refreshMcpSettings()
            }
            if (err.code == "MCP_CONFIRMATION_STALE") {
                requestResync()
            }
            throw err
        }
    }

    suspend fun cancelTurn(conversationId: String, turnId: String): Result<Unit> = runCatching {
        val res = workspaceApi.cancelTurn(conversationId, turnId)
        if (!res.isSuccessful) {
            throw ApiErrorParser.parseHttpError(
                status = res.code(),
                rawBody = runCatching { res.errorBody()?.string() }.getOrNull(),
                headers = res.headers(),
                fallbackMessage = "停止请求未获确认，请重试。",
            )
        }
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "停止请求未获确认，请重试。") }

    suspend fun markResultRead(conversationId: String, messageId: String): Result<Unit> = runCatching {
        val res = workspaceApi.markResultRead(conversationId, messageId)
        if (!res.isSuccessful) {
            throw ApiErrorParser.parseHttpError(res.code(), runCatching { res.errorBody()?.string() }.getOrNull(), res.headers())
        }
    }

    suspend fun updateConversation(
        conversationId: String,
        title: String? = null,
        pinned: Boolean? = null,
        archived: Boolean? = null,
    ): Result<Unit> = runCatching {
        val res = workspaceApi.updateConversation(
            conversationId = conversationId,
            body = UpdateConversationRequest(title = title, pinned = pinned, archived = archived),
        )
        if (!res.isSuccessful) {
            throw ApiErrorParser.parseHttpError(
                status = res.code(),
                rawBody = runCatching { res.errorBody()?.string() }.getOrNull(),
                headers = res.headers(),
                fallbackMessage = "无法保存对话，请重试。",
            )
        }
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法保存对话，请重试。") }

    suspend fun createProject(key: String, name: String, instructions: String) = projectResult {
        workspaceApi.createProject(key, buildJsonObject {
            put("name", name)
            put("instructions", instructions)
        })
    }

    suspend fun updateProject(project: CloudProject, name: String? = null, instructions: String? = null, archived: Boolean? = null) = projectResult {
        workspaceApi.updateProject(project.id, buildJsonObject {
            put("revision", project.revision)
            if (name != null) put("name", name)
            if (instructions != null) put("instructions", instructions)
            if (archived != null) put("archived", archived)
        })
    }

    suspend fun changeProject(conversation: ConversationSummary, destination: String?, referenceEnabled: Boolean? = null) = projectResult {
        workspaceApi.changeProject(conversation.id, buildJsonObject {
            put("expectedProjectId", conversation.projectId?.let { JsonPrimitive(it) } ?: JsonNull)
            if (referenceEnabled != null) put("referenceEnabled", referenceEnabled)
            else put("projectId", destination?.let { JsonPrimitive(it) } ?: JsonNull)
        })
    }

    suspend fun projectMemories(id: String) = projectResult { workspaceApi.projectMemories(id).items }

    suspend fun saveProjectMemory(project: String, key: String, content: String, source: ProjectSource?, editing: ProjectMemory?) = projectResult {
        if (editing == null) {
            workspaceApi.createProjectMemory(project, key, buildJsonObject {
                put("content", content)
                source?.conversationId?.let { put("conversationId", it) }
                source?.messageId?.let { put("messageId", it) }
            })
        } else {
            workspaceApi.editProjectMemory(project, editing.id, buildJsonObject {
                put("content", content)
                put("revision", editing.revision)
            })
        }
    }

    suspend fun deleteProjectMemory(id: String, memory: String) = projectResult {
        val response = workspaceApi.deleteProjectMemory(id, memory)
        if (!response.isSuccessful) throw ApiErrorParser.parseHttpError(response.code(), response.errorBody()?.string(), response.headers())
    }

    suspend fun searchCloudHistory(query: String, projectId: String?, cursor: String?) =
        projectResult { workspaceApi.searchCloudHistory(query, projectId, cursor) }

    private suspend fun <T> projectResult(action: suspend () -> T): Result<T> = try {
        Result.success(action())
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (failure: Exception) {
        Result.failure(ApiErrorParser.fromThrowable(failure, fallbackMessage = "项目操作失败，请重试。"))
    }

    suspend fun suggestTitle(conversationId: String): Result<String> = runCatching {
        workspaceApi.suggestTitle(conversationId).title
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "暂无参考标题") }

    suspend fun saveSkillDraft(turnId: String): Result<Unit> = runCatching {
        val res = workspaceApi.saveSkillDraft(turnId)
        if (!res.isSuccessful) {
            throw ApiErrorParser.parseHttpError(
                status = res.code(),
                rawBody = runCatching { res.errorBody()?.string() }.getOrNull(),
                headers = res.headers(),
                fallbackMessage = "保存技能失败，请重试。",
            )
        }
        refreshSkills()
        Unit
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "保存技能失败，请重试。") }

    suspend fun listAgentSessions(
        conversationId: String,
        limit: Int? = null,
        before: String? = null,
    ): Result<AgentListPage> = runCatching {
        workspaceApi.listAgentSessions(
            id = conversationId,
            limit = limit,
            before = before?.takeIf { it.isNotBlank() },
        )
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载子 Agent。") }

    suspend fun getAgentSession(
        conversationId: String,
        agentId: String,
        limit: Int? = null,
        before: String? = null,
        at: String? = null,
    ): Result<AgentActivityPage> = runCatching {
        workspaceApi.getAgentSession(
            id = conversationId,
            agentId = agentId,
            limit = limit,
            before = before?.takeIf { it.isNotBlank() },
            at = at?.takeIf { it.isNotBlank() },
        )
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "无法加载子线程。") }

    suspend fun submitAgentInstruction(
        conversationId: String,
        turnId: String,
        operationId: String,
        content: String,
    ): Result<SubmitAgentInstructionResponse> = runCatching {
        workspaceApi.submitAgentInstruction(
            conversationId = conversationId,
            turnId = turnId,
            body = SubmitAgentInstructionRequest(operationId = operationId, content = content),
        )
    }.recoverCatching { throw ApiErrorParser.fromThrowable(it, fallbackMessage = "指令未获确认，请重试。") }
}
