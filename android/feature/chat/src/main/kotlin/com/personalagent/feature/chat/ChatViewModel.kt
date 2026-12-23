package com.personalagent.feature.chat

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.personalagent.core.model.AgentActivityPage
import com.personalagent.core.model.AgentListPage
import com.personalagent.core.model.AgentSessionSummary
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.BillingCapabilities
import com.personalagent.core.model.BillingUpdateEvent
import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.ClarificationAnswer
import com.personalagent.core.model.ClarificationReply
import com.personalagent.core.model.ConversationDetail
import com.personalagent.core.model.ConversationSummary
import com.personalagent.core.model.EmailActionDraft
import com.personalagent.core.model.ExportFormatLabels
import com.personalagent.core.model.ExportRequest
import com.personalagent.core.model.McpConfirmationReply
import com.personalagent.core.model.McpConnection
import com.personalagent.core.model.McpMode
import com.personalagent.core.model.McpSelection
import com.personalagent.core.model.McpSettings
import com.personalagent.core.model.Message
import com.personalagent.core.model.Skill
import com.personalagent.core.model.TransformConfirm
import com.personalagent.core.model.UserProfile
import com.personalagent.core.model.pruneMcpSelection
import com.personalagent.core.model.readSkillCommand
import com.personalagent.core.network.BillingRepository
import com.personalagent.core.network.DocumentRepository
import com.personalagent.core.network.DownloadedFileResult
import com.personalagent.core.network.IdempotencyKeyGenerator
import com.personalagent.core.network.MailboxRepository
import com.personalagent.core.network.McpRepository
import com.personalagent.core.network.MediaUploadRepository
import com.personalagent.core.network.ProfileAndImRepository
import com.personalagent.core.network.ScheduledTasksRepository
import com.personalagent.core.network.SharingRepository
import com.personalagent.core.network.SkillMarketRepository
import com.personalagent.core.network.SyncConnectionState
import com.personalagent.core.model.CloudProject
import com.personalagent.core.model.ProjectMemory
import com.personalagent.core.model.ProjectSource
import com.personalagent.core.network.WorkspaceRepository
import com.personalagent.core.storage.AppPreferencesStore
import com.personalagent.feature.composer.DraftAttachmentItem
import com.personalagent.feature.composer.MAX_DRAFT_ATTACHMENTS
import com.personalagent.feature.composer.SpeechPhase
import com.personalagent.feature.composer.SpeechRecorder
import com.personalagent.feature.composer.SpeechUiState
import com.personalagent.feature.composer.resolveThinkingEffort
import com.personalagent.feature.composer.resolveThinkingMode
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import javax.inject.Inject

fun findActiveClarification(detail: ConversationDetail?): Message? {
    if (detail == null || detail.conversation.archived) return null
    val chatMessages = detail.messages.filter { it.scheduledRunId.isNullOrBlank() }
    val assistantStatuses = chatMessages
        .filter { it.role == "assistant" }
        .associate { it.turnId to it.status }
    val answeredTurnIds = chatMessages
        .filter { !it.clarificationReplyTo.isNullOrBlank() && assistantStatuses[it.turnId] != "failed" }
        .mapNotNull { it.clarificationReplyTo }
        .toSet()
    return chatMessages.lastOrNull {
        it.status == "completed" && it.clarification != null && it.turnId !in answeredTurnIds
    }
}

fun findActiveFollowUpMessage(
    detail: ConversationDetail?,
    dismissed: Pair<String, String>?,
): Message? {
    if (detail == null || detail.conversation.archived || detail.scheduledExecution == true) return null
    val interactive = detail.messages.filter { it.scheduledRunId.isNullOrBlank() }
    val latest = interactive.lastOrNull() ?: return null
    if (latest.role != "assistant" || latest.status != "completed") return null
    if (latest.followUpQuestions.isNullOrEmpty()) return null
    if (dismissed != null && dismissed.first == detail.conversation.id && dismissed.second == latest.id) return null
    return latest
}

private data class RepoConversationSnapshot(
    val conversations: List<ConversationSummary>,
    val selectedConversationId: String,
    val detail: ConversationDetail?,
    val detailLoading: Boolean,
    val detailError: String?,
)

private data class CatalogSnapshot(
    val models: List<ChatModel>,
    val skills: List<Skill>,
    val scheduledTasksEnabled: Boolean,
    val exportFormats: List<String>,
    val hasUnreadAnnouncements: Boolean,
)

private data class SyncSnapshot(
    val connectionState: SyncConnectionState,
    val syncError: String?,
    val defaultModelId: String?,
)

private data class AgentSnapshot(
    val revision: Int,
    val confirmationRevision: Int,
    val globalRevision: Int,
    val sessionRevisions: Map<String, Int>,
    val fileRevision: Int,
    val page: AgentListPage?,
    val loading: Boolean,
    val error: String?,
)

private data class RuntimeSnapshot(
    val mcpSettings: McpSettings?,
    val agents: AgentSnapshot,
)

private data class PendingAgentInstruction(
    val turnId: String,
    val content: String,
    val operationId: String,
)

private data class LocalChatState(
    val draftProjectId: String? = null,
    val conversationModels: Map<String, String> = emptyMap(),
    val prompt: String = "",
    val thinkingMode: String = "default",
    val thinkingEffort: String = "",
    val replyToClarificationTurnId: String = "",
    val draftAttachments: List<DraftAttachmentItem> = emptyList(),
    val speechState: SpeechUiState = SpeechUiState(),
    val sending: Boolean = false,
    val stoppingTurnId: String = "",
    val workspaceFailure: String? = null,
    val savingSkillTurnIds: Set<String> = emptySet(),
    val savedSkillTurnIds: Set<String> = emptySet(),
    val dismissedFollowUp: Pair<String, String>? = null,
    val profile: UserProfile? = null,
    val billingCapabilities: BillingCapabilities = BillingCapabilities(),
    val mcpSelection: McpSelection = McpSelection(),
    val composerFocusNonce: Int = 0,
)

data class ChatUiState(
    val draftProjectId: String? = null,
    val conversations: List<ConversationSummary> = emptyList(),
    val selectedConversationId: String = "",
    val detail: ConversationDetail? = null,
    val detailLoading: Boolean = false,
    val detailError: String? = null,
    val models: List<ChatModel> = emptyList(),
    val selectedModelId: String = "",
    val currentModel: ChatModel? = null,
    val skills: List<Skill> = emptyList(),
    val scheduledTasksEnabled: Boolean = false,
    val exportFormats: List<String> = emptyList(),
    val hasUnreadAnnouncements: Boolean = false,
    val connectionState: SyncConnectionState = SyncConnectionState.SYNCING,
    val syncError: String? = null,
    val prompt: String = "",
    val thinkingMode: String = "default",
    val thinkingEffort: String = "",
    val replyToClarificationTurnId: String = "",
    val draftAttachments: List<DraftAttachmentItem> = emptyList(),
    val speechState: SpeechUiState = SpeechUiState(),
    val sending: Boolean = false,
    val stoppingTurnId: String = "",
    val workspaceFailure: String? = null,
    val activeTurn: Message? = null,
    val activeClarification: Message? = null,
    val pendingMcpConfirmation: Message? = null,
    val latestAssistant: Message? = null,
    val followUpMessage: Message? = null,
    val unreadResultMessageId: String? = null,
    val savingSkillTurnIds: Set<String> = emptySet(),
    val savedSkillTurnIds: Set<String> = emptySet(),
    val dismissedFollowUp: Pair<String, String>? = null,
    val profile: UserProfile? = null,
    val billingCapabilities: BillingCapabilities = BillingCapabilities(),
    val mcpSettings: McpSettings? = null,
    val mcpSelection: McpSelection = McpSelection(),
    val composerFocusNonce: Int = 0,
    val agentRevision: Int = 0,
    val agentConfirmationRevision: Int = 0,
    val agentGlobalRevision: Int = 0,
    val agentSessionRevisions: Map<String, Int> = emptyMap(),
    val fileRevision: Int = 0,
    val agentListPage: AgentListPage? = null,
    val agentListLoading: Boolean = false,
    val agentListError: String? = null,
    val instructionTurnId: String? = null,
) {
    val activeAgents: List<AgentSessionSummary> get() = agentListPage?.active.orEmpty()
    val mcpAvailable: Boolean get() = mcpSettings?.available == true
    val mcpConnections: List<McpConnection> get() = mcpSettings?.items.orEmpty()
    val mcpEnabledCount: Int get() = mcpConnections.count { it.enabled && it.isConfigured }
    val replyingToClarification: Boolean
        get() = activeClarification != null && replyToClarificationTurnId == activeClarification.turnId
    val mcpManualSelectionInvalid: Boolean
        get() = mcpAvailable &&
            mcpSelection.mode == McpMode.MANUAL &&
            mcpSelection.connectionIds.isEmpty() &&
            !replyingToClarification
    val generating: Boolean get() = activeTurn != null
    val canSendInstruction: Boolean
        get() = !instructionTurnId.isNullOrBlank() &&
            prompt.trim().isNotEmpty() &&
            !sending &&
            speechState.phase == SpeechPhase.IDLE &&
            draftAttachments.isEmpty()
    val canSend: Boolean
        get() = prompt.trim().isNotEmpty() &&
            currentModel != null &&
            !generating &&
            !sending &&
            speechState.phase == SpeechPhase.IDLE &&
            draftAttachments.all { it.isReady } &&
            (selectedConversationId.isBlank() || detail != null) &&
            !mcpManualSelectionInvalid
    val canRetry: Boolean
        get() = currentModel != null && !generating && !sending
    val canSendFollowUp: Boolean
        get() = canRetry && replyToClarificationTurnId.isEmpty() && followUpMessage != null && selectedConversationId.isNotBlank()
    val activeExportFormats: List<String>
        get() = if (detail?.scheduledExecution == true || detail?.conversation?.archived == true) {
            emptyList()
        } else {
            exportFormats
        }
}

@HiltViewModel
class ChatViewModel @Inject constructor(
    @ApplicationContext private val appContext: Context,
    private val workspaceRepository: WorkspaceRepository,
    private val preferencesStore: AppPreferencesStore,
    val mediaUploadRepository: MediaUploadRepository,
    val documentRepository: DocumentRepository,
    val billingRepository: BillingRepository,
    val sharingRepository: SharingRepository,
    val skillMarketRepository: SkillMarketRepository,
    val scheduledTasksRepository: ScheduledTasksRepository,
    val profileAndImRepository: ProfileAndImRepository,
    val mcpRepository: McpRepository,
    val mailboxRepository: MailboxRepository,
    private val idempotencyKeyGenerator: IdempotencyKeyGenerator,
) : ViewModel() {

    fun applyEmailDraftUpdate(draft: EmailActionDraft) {
        workspaceRepository.applyEmailDraftUpdate(draft)
    }

    val billingUpdates: SharedFlow<BillingUpdateEvent> = workspaceRepository.billingUpdates
    val billingResyncs: SharedFlow<Int> = workspaceRepository.billingResyncs

    private val localState = MutableStateFlow(LocalChatState())
    private val agentListPage = MutableStateFlow<AgentListPage?>(null)
    private val agentListLoading = MutableStateFlow(false)
    private val agentListError = MutableStateFlow<String?>(null)
    private val agentManualRetry = MutableStateFlow(0)
    private var pendingInstruction: PendingAgentInstruction? = null
    private val _snackbarEvents = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val snackbarEvents: SharedFlow<String> = _snackbarEvents.asSharedFlow()

    init {
        viewModelScope.launch {
            profileAndImRepository.getProfile().onSuccess { p ->
                localState.update { it.copy(profile = p) }
            }
        }
        viewModelScope.launch {
            billingRepository.getCapabilities().onSuccess { caps ->
                localState.update { it.copy(billingCapabilities = caps) }
            }
        }
        viewModelScope.launch {
            workspaceRepository.selectedConversationId.collectLatest { conversationId ->
                agentListPage.value = null
                agentListError.value = null
                if (conversationId.isBlank()) {
                    agentListLoading.value = false
                    return@collectLatest
                }
                val triggers = Channel<Unit>(Channel.CONFLATED)
                triggers.trySend(Unit)
                val observerJob = launch {
                    merge(
                        workspaceRepository.agentRevision.drop(1),
                        agentManualRetry.drop(1),
                    ).collect {
                        triggers.trySend(Unit)
                    }
                }
                try {
                    var firstFetch = true
                    for (signal in triggers) {
                        if (!firstFetch) {
                            delay(250L)
                            while (triggers.tryReceive().isSuccess) {
                                // Coalesce rapid SSE bursts without cancelling in-flight HTTP calls.
                            }
                        }
                        firstFetch = false
                        if (agentListPage.value == null) {
                            agentListLoading.value = true
                        }
                        workspaceRepository.listAgentSessions(conversationId)
                            .onSuccess { page ->
                                if (workspaceRepository.selectedConversationId.value == conversationId) {
                                    agentListPage.value = page
                                    agentListError.value = null
                                }
                            }
                            .onFailure { err ->
                                if (workspaceRepository.selectedConversationId.value == conversationId) {
                                    agentListError.value = err.message ?: "无法加载子 Agent。"
                                }
                            }
                        if (workspaceRepository.selectedConversationId.value == conversationId) {
                            agentListLoading.value = false
                        }
                    }
                } finally {
                    observerJob.cancel()
                    triggers.close()
                }
            }
        }
    }

    private val inFlightReadKeys = mutableSetOf<String>()
    private val uploadJobs = mutableMapOf<String, Job>()
    private val speechRecorder = SpeechRecorder()
    private var transcribeJob: Job? = null

    private val repoSnapshotFlow = combine(
        workspaceRepository.conversations,
        workspaceRepository.selectedConversationId,
        workspaceRepository.detail,
        workspaceRepository.detailLoading,
        workspaceRepository.detailError,
    ) { conversations, selectedId, detail, loading, detailError ->
        RepoConversationSnapshot(conversations, selectedId, detail, loading, detailError)
    }

    private val catalogFlow = combine(
        workspaceRepository.models,
        workspaceRepository.skills,
        workspaceRepository.scheduledTasksEnabled,
        workspaceRepository.exportFormats,
        workspaceRepository.hasUnreadAnnouncements,
    ) { models, skills, scheduledEnabled, exportFormats, unreadAnnouncements ->
        CatalogSnapshot(models, skills, scheduledEnabled, exportFormats, unreadAnnouncements)
    }

    private val syncFlow = combine(
        workspaceRepository.connectionState,
        workspaceRepository.syncError,
        preferencesStore.defaultModelId,
    ) { connectionState, syncError, defaultModelId ->
        SyncSnapshot(connectionState, syncError, defaultModelId)
    }

    private val agentMetaFlow = combine(
        workspaceRepository.agentRevision,
        workspaceRepository.agentConfirmationRevision,
        workspaceRepository.agentGlobalRevision,
        workspaceRepository.agentSessionRevisions,
        workspaceRepository.fileRevision,
    ) { revision, confirmationRevision, globalRevision, sessionRevisions, fileRevision ->
        listOf(revision, confirmationRevision, globalRevision, sessionRevisions, fileRevision)
    }

    private val agentSnapshotFlow = combine(
        agentMetaFlow,
        agentListPage,
        agentListLoading,
        agentListError,
    ) { meta, page, loading, error ->
        @Suppress("UNCHECKED_CAST")
        AgentSnapshot(
            revision = meta[0] as Int,
            confirmationRevision = meta[1] as Int,
            globalRevision = meta[2] as Int,
            sessionRevisions = meta[3] as Map<String, Int>,
            fileRevision = meta[4] as Int,
            page = page,
            loading = loading,
            error = error,
        )
    }

    private val runtimeFlow = combine(
        workspaceRepository.mcpSettings,
        agentSnapshotFlow,
    ) { mcpSettings, agents ->
        RuntimeSnapshot(mcpSettings, agents)
    }

    val uiState: StateFlow<ChatUiState> = combine(
        repoSnapshotFlow,
        catalogFlow,
        syncFlow,
        runtimeFlow,
        localState,
    ) { repo, catalog, sync, runtime, local ->
        val mcpSettings = runtime.mcpSettings
        val agents = runtime.agents
        val previousModelId = repo.detail?.messages
            ?.lastOrNull { it.scheduledRunId.isNullOrBlank() && it.role == "assistant" && !it.modelId.isNullOrBlank() }
            ?.modelId
        val storedDefault = sync.defaultModelId?.takeIf { id -> catalog.models.any { it.id == id } }
        val fallbackDefault = storedDefault ?: catalog.models.firstOrNull()?.id.orEmpty()
        val selectedModelId = if (repo.selectedConversationId.isNotBlank()) {
            local.conversationModels[repo.selectedConversationId] ?: previousModelId ?: fallbackDefault
        } else {
            fallbackDefault
        }
        val currentModel = catalog.models.firstOrNull { it.id == selectedModelId }
        val messages = repo.detail?.messages.orEmpty()
        val activeTurn = messages.firstOrNull { it.status == "queued" || it.status == "generating" }
        val activeClarification = findActiveClarification(repo.detail)
        val pendingMcpConfirmation = findPendingMcpConfirmation(repo.detail)
        val latestAssistant = messages
            .filter { it.scheduledRunId.isNullOrBlank() && it.role == "assistant" }
            .lastOrNull()
        val followUpMessage = findActiveFollowUpMessage(repo.detail, local.dismissedFollowUp)
        val unreadResultMessageId = repo.conversations
            .firstOrNull { it.id == repo.selectedConversationId }
            ?.unreadResult
            ?.messageId
        val effectiveMcpSelection = if (mcpSettings != null) {
            pruneMcpSelection(local.mcpSelection, mcpSettings.items)
        } else {
            local.mcpSelection
        }
        val instructionTurnId = repo.detail
            ?.takeIf { !it.conversation.archived }
            ?.agentInputTurnId
            ?.takeIf { it.isNotBlank() }

        ChatUiState(
            conversations = repo.conversations,
            selectedConversationId = repo.selectedConversationId,
            detail = repo.detail,
            detailLoading = repo.detailLoading,
            detailError = repo.detailError,
            models = catalog.models,
            selectedModelId = selectedModelId,
            currentModel = currentModel,
            skills = catalog.skills,
            scheduledTasksEnabled = catalog.scheduledTasksEnabled,
            exportFormats = catalog.exportFormats,
            hasUnreadAnnouncements = catalog.hasUnreadAnnouncements,
            connectionState = sync.connectionState,
            syncError = sync.syncError,
            draftProjectId = local.draftProjectId,
            prompt = local.prompt,
            thinkingMode = local.thinkingMode,
            thinkingEffort = local.thinkingEffort,
            replyToClarificationTurnId = local.replyToClarificationTurnId,
            draftAttachments = local.draftAttachments,
            speechState = local.speechState,
            sending = local.sending,
            stoppingTurnId = local.stoppingTurnId,
            workspaceFailure = local.workspaceFailure,
            activeTurn = activeTurn,
            activeClarification = activeClarification,
            pendingMcpConfirmation = pendingMcpConfirmation,
            latestAssistant = latestAssistant,
            followUpMessage = followUpMessage,
            unreadResultMessageId = unreadResultMessageId,
            savingSkillTurnIds = local.savingSkillTurnIds,
            savedSkillTurnIds = local.savedSkillTurnIds,
            profile = local.profile,
            billingCapabilities = local.billingCapabilities,
            mcpSettings = mcpSettings,
            mcpSelection = effectiveMcpSelection,
            composerFocusNonce = local.composerFocusNonce,
            agentRevision = agents.revision,
            agentConfirmationRevision = agents.confirmationRevision,
            agentGlobalRevision = agents.globalRevision,
            agentSessionRevisions = agents.sessionRevisions,
            fileRevision = agents.fileRevision,
            agentListPage = agents.page,
            agentListLoading = agents.loading,
            agentListError = agents.error,
            instructionTurnId = instructionTurnId,
        )
    }.stateIn(
        scope = viewModelScope,
        started = SharingStarted.WhileSubscribed(5_000),
        initialValue = ChatUiState(),
    )

    override fun onCleared() {
        super.onCleared()
        speechRecorder.cancel()
        transcribeJob?.cancel()
        uploadJobs.values.forEach { it.cancel() }
        uploadJobs.clear()
    }

    val projects = workspaceRepository.projects
    val projectRevision = workspaceRepository.projectRevision

    suspend fun createProject(key: String, name: String, instructions: String) =
        workspaceRepository.createProject(key, name, instructions)
    suspend fun updateProject(project: CloudProject, name: String? = null, instructions: String? = null, archived: Boolean? = null) =
        workspaceRepository.updateProject(project, name, instructions, archived)
    suspend fun moveConversation(conversation: ConversationSummary, destination: String?) =
        workspaceRepository.changeProject(conversation, destination)
    suspend fun changeProjectReference(conversation: ConversationSummary) =
        workspaceRepository.changeProject(conversation, null, !conversation.projectReferenceEnabled)
    suspend fun projectMemories(id: String) = workspaceRepository.projectMemories(id)
    suspend fun saveProjectMemory(project: String, key: String, content: String, source: ProjectSource?, editing: ProjectMemory?) =
        workspaceRepository.saveProjectMemory(project, key, content, source, editing)
    suspend fun deleteProjectMemory(project: String, memory: String) =
        workspaceRepository.deleteProjectMemory(project, memory)
    suspend fun searchCloudHistory(query: String, projectId: String?, cursor: String?) =
        workspaceRepository.searchCloudHistory(query, projectId, cursor)

    fun startNewConversation(projectId: String? = null) {
        if (localState.value.sending) return
        clearDraftAttachments(discardRemote = true)
        cancelVoiceInput(silent = true)
        pendingInstruction = null
        workspaceRepository.selectConversation("")
        localState.update {
            it.copy(
                draftProjectId = projectId,
                prompt = "",
                replyToClarificationTurnId = "",
                dismissedFollowUp = null,
                workspaceFailure = null,
            )
        }
    }

    fun selectConversation(conversationId: String) {
        if (localState.value.sending) return
        val changing = uiState.value.selectedConversationId != conversationId
        if (changing) {
            clearDraftAttachments(discardRemote = true)
            cancelVoiceInput(silent = true)
            pendingInstruction = null
        }
        workspaceRepository.selectConversation(conversationId)
        localState.update {
            it.copy(
                draftProjectId = null,
                prompt = if (changing) "" else it.prompt,
                replyToClarificationTurnId = if (changing) "" else it.replyToClarificationTurnId,
                dismissedFollowUp = if (changing) null else it.dismissedFollowUp,
                workspaceFailure = null,
            )
        }
    }

    fun retryLoadDetail() {
        workspaceRepository.retryDetail()
    }

    fun requestResync() {
        workspaceRepository.requestResync()
    }

    fun updatePrompt(value: String) {
        localState.update { it.copy(prompt = value, workspaceFailure = null) }
    }

    fun selectStarterPrompt(text: String) {
        localState.update { it.copy(prompt = text, workspaceFailure = null) }
    }

    fun selectModel(modelId: String) {
        val selectedConversation = uiState.value.selectedConversationId
        if (selectedConversation.isNotBlank()) {
            localState.update {
                it.copy(
                    conversationModels = it.conversationModels + (selectedConversation to modelId),
                    thinkingMode = "default",
                    thinkingEffort = "",
                )
            }
        } else {
            localState.update { it.copy(thinkingMode = "default", thinkingEffort = "") }
            viewModelScope.launch {
                preferencesStore.setDefaultModelId(modelId)
            }
        }
    }

    fun selectThinkingMode(mode: String) {
        localState.update { it.copy(thinkingMode = mode, thinkingEffort = "") }
    }

    fun selectThinkingEffort(effort: String) {
        localState.update { it.copy(thinkingEffort = effort) }
    }

    fun refreshModels() {
        viewModelScope.launch {
            workspaceRepository.refreshModels()
                .onSuccess {
                    localState.update { it.copy(workspaceFailure = null) }
                    _snackbarEvents.tryEmit("模型目录已更新")
                }
                .onFailure { err ->
                    localState.update { it.copy(workspaceFailure = err.message ?: "无法加载模型目录，请重试。") }
                }
        }
    }

    fun addDraftAttachments(uris: List<Uri>) {
        if (uris.isEmpty() || localState.value.sending) return
        val currentCount = localState.value.draftAttachments.size
        val remaining = (MAX_DRAFT_ATTACHMENTS - currentCount).coerceAtLeast(0)
        if (remaining == 0) {
            _snackbarEvents.tryEmit("单轮最多添加 $MAX_DRAFT_ATTACHMENTS 个附件")
            return
        }
        val toAdd = uris.take(remaining).map { uri ->
            val meta = queryUriMetadata(uri)
            DraftAttachmentItem(
                key = idempotencyKeyGenerator.next(),
                uriString = uri.toString(),
                name = meta.name,
                sizeBytes = meta.sizeBytes,
                mimeType = meta.mimeType,
                uploading = true,
            )
        }
        localState.update { it.copy(draftAttachments = it.draftAttachments + toAdd) }
        toAdd.forEach { startUpload(it) }
    }

    fun retryDraftAttachment(key: String) {
        val item = localState.value.draftAttachments.firstOrNull { it.key == key } ?: return
        if (item.uploading || localState.value.sending) return
        startUpload(item)
    }

    fun removeDraftAttachment(key: String) {
        uploadJobs.remove(key)?.cancel()
        localState.update { state ->
            state.copy(draftAttachments = state.draftAttachments.filterNot { it.key == key })
        }
        viewModelScope.launch {
            mediaUploadRepository.discardDraftAttachment(key)
        }
    }

    private fun clearDraftAttachments(discardRemote: Boolean) {
        val existing = localState.value.draftAttachments
        uploadJobs.values.forEach { it.cancel() }
        uploadJobs.clear()
        localState.update { it.copy(draftAttachments = emptyList()) }
        if (discardRemote && existing.isNotEmpty()) {
            viewModelScope.launch {
                existing.forEach { mediaUploadRepository.discardDraftAttachment(it.key) }
            }
        }
    }

    private fun startUpload(item: DraftAttachmentItem) {
        if (uploadJobs.containsKey(item.key)) return
        updateDraft(item.key) { it.copy(uploading = true, error = null, remoteId = null) }
        val uri = Uri.parse(item.uriString)
        val job = viewModelScope.launch {
            try {
                val result = mediaUploadRepository.uploadDraftAttachment(
                    uploadKey = item.key,
                    fileName = item.name,
                    contentType = item.mimeType,
                    contentLength = if (item.sizeBytes > 0) item.sizeBytes else -1L,
                    openStream = { appContext.contentResolver.openInputStream(uri) },
                )
                result
                    .onSuccess { remoteId ->
                        updateDraft(item.key) { it.copy(remoteId = remoteId, uploading = false, error = null) }
                    }
                    .onFailure { err ->
                        updateDraft(item.key) {
                            it.copy(remoteId = null, uploading = false, error = err.message ?: "上传失败")
                        }
                    }
            } catch (e: CancellationException) {
                throw e
            } finally {
                uploadJobs.remove(item.key)
            }
        }
        uploadJobs[item.key] = job
    }

    private fun updateDraft(key: String, transform: (DraftAttachmentItem) -> DraftAttachmentItem) {
        localState.update { state ->
            state.copy(
                draftAttachments = state.draftAttachments.map { item ->
                    if (item.key == key) transform(item) else item
                },
            )
        }
    }

    private data class UriMetadata(val name: String, val sizeBytes: Long, val mimeType: String?)

    private fun queryUriMetadata(uri: Uri): UriMetadata {
        val resolver = appContext.contentResolver
        val mimeType = resolver.getType(uri)
        var name = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "attachment"
        var size = 0L
        runCatching {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        val queried = cursor.getString(nameIdx)
                        if (!queried.isNullOrBlank()) name = queried
                    }
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        size = cursor.getLong(sizeIdx).coerceAtLeast(0L)
                    }
                }
            }
        }
        return UriMetadata(name = name, sizeBytes = size, mimeType = mimeType)
    }

    fun startVoiceRecording() {
        if (localState.value.sending || localState.value.speechState.phase != SpeechPhase.IDLE) return
        val started = speechRecorder.start(
            scope = viewModelScope,
            onElapsedSeconds = { sec ->
                localState.update { current ->
                    if (current.speechState.phase == SpeechPhase.RECORDING) {
                        current.copy(speechState = current.speechState.copy(elapsedSeconds = sec))
                    } else {
                        current
                    }
                }
            },
            onLimitReached = {
                finishVoiceRecording()
            },
            onInterrupted = { msg ->
                localState.update {
                    it.copy(speechState = SpeechUiState(phase = SpeechPhase.IDLE, statusMessage = msg, isError = true))
                }
            },
        )
        if (started) {
            localState.update {
                it.copy(speechState = SpeechUiState(phase = SpeechPhase.RECORDING, elapsedSeconds = 0))
            }
        }
    }

    fun onVoicePermissionDenied() {
        localState.update {
            it.copy(
                speechState = SpeechUiState(
                    phase = SpeechPhase.IDLE,
                    statusMessage = "麦克风权限未开启。请在系统设置中允许访问麦克风后重试。",
                    isError = true,
                ),
            )
        }
    }

    fun finishVoiceRecording() {
        if (localState.value.speechState.phase != SpeechPhase.RECORDING) return
        localState.update {
            it.copy(speechState = SpeechUiState(phase = SpeechPhase.TRANSCRIBING))
        }
        transcribeJob?.cancel()
        transcribeJob = viewModelScope.launch {
            val wavBytes = speechRecorder.finishAndEncodeWav()
            if (wavBytes == null) {
                localState.update {
                    it.copy(
                        speechState = SpeechUiState(
                            phase = SpeechPhase.IDLE,
                            statusMessage = "没有录到语音。请重新录音。",
                            isError = true,
                        ),
                    )
                }
                return@launch
            }
            mediaUploadRepository.transcribeSpeech(wavBytes)
                .onSuccess { text ->
                    val trimmed = text.trim()
                    if (trimmed.isEmpty()) {
                        localState.update {
                            it.copy(
                                speechState = SpeechUiState(
                                    phase = SpeechPhase.IDLE,
                                    statusMessage = "没有识别到文字。请靠近麦克风再试一次。",
                                    isError = true,
                                ),
                            )
                        }
                    } else {
                        localState.update { state ->
                            val sep = if (state.prompt.isNotEmpty() && !state.prompt.last().isWhitespace()) "\n" else ""
                            state.copy(
                                prompt = state.prompt + sep + trimmed,
                                speechState = SpeechUiState(
                                    phase = SpeechPhase.IDLE,
                                    statusMessage = "转写已加入草稿。",
                                    isError = false,
                                ),
                            )
                        }
                    }
                }
                .onFailure { err ->
                    localState.update {
                        it.copy(
                            speechState = SpeechUiState(
                                phase = SpeechPhase.IDLE,
                                statusMessage = err.message ?: "语音识别失败，请稍后再试。",
                                isError = true,
                            ),
                        )
                    }
                }
        }
    }

    fun cancelVoiceInput(silent: Boolean = false) {
        val wasBusy = localState.value.speechState.phase != SpeechPhase.IDLE
        speechRecorder.cancel()
        transcribeJob?.cancel()
        transcribeJob = null
        if (wasBusy) {
            localState.update {
                it.copy(
                    speechState = SpeechUiState(
                        phase = SpeechPhase.IDLE,
                        statusMessage = if (silent) null else "已取消语音输入。",
                        isError = false,
                    ),
                )
            }
        }
    }

    fun dismissVoiceStatus() {
        localState.update { it.copy(speechState = it.speechState.copy(statusMessage = null, isError = false)) }
    }

    fun downloadConversationFile(
        conversationId: String,
        fileId: String,
        fileName: String,
        preferredMimeType: String? = null,
        onDownloaded: (DownloadedFileResult) -> Unit,
    ) {
        viewModelScope.launch {
            _snackbarEvents.tryEmit("正在下载 $fileName…")
            mediaUploadRepository.downloadConversationFile(
                context = appContext,
                conversationId = conversationId,
                fileId = fileId,
                fileName = fileName,
                preferredMimeType = preferredMimeType,
            ).onSuccess { result ->
                val msg = if (result.savedToDownloads) {
                    "已保存到下载目录：${result.displayName}"
                } else {
                    "文件已下载：${result.displayName}"
                }
                _snackbarEvents.tryEmit(msg)
                onDownloaded(result)
            }.onFailure { err ->
                _snackbarEvents.tryEmit(err.message ?: "文件下载失败，请重试。")
            }
        }
    }

    fun enterClarificationChatReply(turnId: String) {
        localState.update { it.copy(replyToClarificationTurnId = turnId) }
    }

    fun exitClarificationChatReply() {
        localState.update { it.copy(replyToClarificationTurnId = "") }
    }

    fun sendPrompt() {
        val state = uiState.value
        val instructionTurnId = state.instructionTurnId
        if (!instructionTurnId.isNullOrBlank()) {
            if (state.canSendInstruction) {
                viewModelScope.launch { sendAgentInstruction(instructionTurnId) }
            }
            return
        }
        if (state.mcpManualSelectionInvalid) {
            localState.update { it.copy(workspaceFailure = "请为本轮选择一个 MCP 连接。") }
            return
        }
        if (!state.canSend) return
        val attachmentIds = state.draftAttachments.mapNotNull { it.remoteId }
        val activeClarification = state.activeClarification
        if (activeClarification != null && activeClarification.turnId == state.replyToClarificationTurnId) {
            viewModelScope.launch {
                enqueueInternal(
                    content = state.prompt.trim(),
                    attachmentIds = attachmentIds,
                    clarificationReply = ClarificationReply(turnId = activeClarification.turnId),
                    clearPromptOnSuccess = true,
                )
            }
            return
        }
        val command = readSkillCommand(state.prompt, state.skills)
        if (command != null && (command.skill == null || command.request.isEmpty())) {
            val message = when {
                command.ambiguous -> "找到多个同名技能，请从技能列表选择。"
                command.skill != null -> "请输入要交给该技能的任务。"
                else -> "请从技能列表选择当前可用的技能。"
            }
            localState.update { it.copy(workspaceFailure = message) }
            return
        }
        viewModelScope.launch {
            enqueueInternal(
                content = state.prompt.trim(),
                attachmentIds = attachmentIds,
                skillId = command?.skill?.id,
                clearPromptOnSuccess = true,
            )
        }
    }

    suspend fun submitClarificationAnswers(
        turnId: String,
        answers: List<ClarificationAnswer>,
    ): String? {
        if (localState.value.sending) return "正在提交，请稍候。"
        return enqueueInternal(
            content = null,
            clarificationReply = ClarificationReply(turnId = turnId, answers = answers),
            clearPromptOnSuccess = false,
            reportWorkspaceFailure = false,
        )
    }

    fun retryTurn(turnId: String) {
        val state = uiState.value
        if (state.selectedConversationId.isBlank() || !state.canRetry) return
        val userMessage = state.detail?.messages
            ?.firstOrNull { it.turnId == turnId && it.role == "user" }
            ?: return
        if (!userMessage.clarificationReplyTo.isNullOrBlank()) return
        viewModelScope.launch {
            enqueueInternal(
                content = userMessage.content,
                attachmentIds = userMessage.attachments.orEmpty().map { it.id },
                retryOf = turnId,
                clearPromptOnSuccess = false,
            )
        }
    }

    fun exportReply(sourceMessageId: String, format: String) {
        val state = uiState.value
        if (state.selectedConversationId.isBlank() || !state.canRetry) return
        val label = ExportFormatLabels[format] ?: format
        viewModelScope.launch {
            enqueueInternal(
                content = "将这条回复导出为 $label",
                exportRequest = ExportRequest(format = format, sourceMessageId = sourceMessageId),
                clearPromptOnSuccess = false,
            )
        }
    }

    fun sendFollowUpQuestion(messageId: String, question: String) {
        val state = uiState.value
        val conversationId = state.selectedConversationId
        if (conversationId.isBlank() || !state.canSendFollowUp) return
        val trimmed = question.trim()
        if (trimmed.isEmpty()) return
        viewModelScope.launch {
            enqueueInternal(
                content = trimmed,
                attachmentIds = emptyList(),
                followUpFromMessageId = messageId,
                clearPromptOnSuccess = false,
                onResult = { err ->
                    if (err == null) {
                        localState.update { it.copy(dismissedFollowUp = conversationId to messageId) }
                    } else if (err is ApiException && (err.code == "FOLLOW_UP_STALE" || err.code == "TURN_IN_PROGRESS" || (err.status == 400 && err.code == "INVALID_REQUEST"))) {
                        localState.update { it.copy(dismissedFollowUp = conversationId to messageId) }
                        workspaceRepository.requestResync()
                    }
                },
            )
        }
    }

    suspend fun confirmTransform(draftId: String): String? {
        val state = uiState.value
        if (state.selectedConversationId.isBlank() || !state.canRetry) {
            return "当前有任务正在执行，请稍候。"
        }
        return enqueueInternal(
            content = null,
            transformConfirm = TransformConfirm(draftId = draftId),
            clearPromptOnSuccess = false,
            reportWorkspaceFailure = false,
        )
    }

    fun stopActiveTurn() {
        val state = uiState.value
        val activeTurn = state.activeTurn ?: return
        if (state.selectedConversationId.isBlank() || !activeTurn.scheduledRunId.isNullOrBlank()) return
        if (localState.value.stoppingTurnId == activeTurn.turnId) return
        viewModelScope.launch {
            localState.update { it.copy(stoppingTurnId = activeTurn.turnId, workspaceFailure = null) }
            workspaceRepository.cancelTurn(state.selectedConversationId, activeTurn.turnId)
                .onFailure { err ->
                    localState.update { it.copy(workspaceFailure = err.message ?: "停止请求未获确认，请重试。") }
                }
            localState.update { current ->
                if (current.stoppingTurnId == activeTurn.turnId) current.copy(stoppingTurnId = "") else current
            }
        }
    }

    suspend fun renameConversation(conversationId: String, newTitle: String): Result<Unit> {
        return workspaceRepository.updateConversation(conversationId, title = newTitle)
            .onSuccess { _snackbarEvents.tryEmit("对话标题已更新") }
    }

    suspend fun suggestTitle(conversationId: String): Result<String> {
        return workspaceRepository.suggestTitle(conversationId)
    }

    fun togglePin(item: ConversationSummary) {
        val nextPinned = !item.pinned
        viewModelScope.launch {
            workspaceRepository.updateConversation(item.id, pinned = nextPinned)
                .onSuccess { _snackbarEvents.tryEmit(if (nextPinned) "已置顶对话" else "已取消置顶") }
                .onFailure { err -> _snackbarEvents.tryEmit(err.message ?: "无法保存对话，请重试。") }
        }
    }

    fun toggleArchive(item: ConversationSummary) {
        val nextArchived = !item.archived
        viewModelScope.launch {
            workspaceRepository.updateConversation(item.id, archived = nextArchived)
                .onSuccess { _snackbarEvents.tryEmit(if (nextArchived) "已归档对话" else "已取消归档") }
                .onFailure { err -> _snackbarEvents.tryEmit(err.message ?: "无法保存对话，请重试。") }
        }
    }

    fun saveSkillDraft(turnId: String) {
        if (turnId in localState.value.savingSkillTurnIds) return
        viewModelScope.launch {
            localState.update { it.copy(savingSkillTurnIds = it.savingSkillTurnIds + turnId) }
            workspaceRepository.saveSkillDraft(turnId)
                .onSuccess {
                    localState.update {
                        it.copy(
                            savingSkillTurnIds = it.savingSkillTurnIds - turnId,
                            savedSkillTurnIds = it.savedSkillTurnIds + turnId,
                        )
                    }
                    _snackbarEvents.tryEmit("技能已保存")
                }
                .onFailure { err ->
                    localState.update { it.copy(savingSkillTurnIds = it.savingSkillTurnIds - turnId) }
                    _snackbarEvents.tryEmit(err.message ?: "保存技能失败，请重试。")
                }
        }
    }

    fun markResultRead(conversationId: String, messageId: String) {
        val key = "$conversationId:$messageId"
        if (!inFlightReadKeys.add(key)) return
        viewModelScope.launch {
            workspaceRepository.markResultRead(conversationId, messageId)
                .onFailure { inFlightReadKeys.remove(key) }
                .onSuccess { inFlightReadKeys.remove(key) }
        }
    }

    fun notifyComingSoon(featureName: String) {
        _snackbarEvents.tryEmit("$featureName 将在下一阶段上线")
    }

    fun notifyMessage(message: String) {
        _snackbarEvents.tryEmit(message)
    }

    fun updateProfile(profile: UserProfile) {
        localState.update { it.copy(profile = profile) }
    }

    suspend fun refreshSkills() {
        workspaceRepository.refreshSkills()
    }

    fun updateMcpSelection(selection: McpSelection) {
        localState.update { it.copy(mcpSelection = selection, workspaceFailure = null) }
    }

    fun onMcpSettingsUpdated(settings: McpSettings) {
        workspaceRepository.updateMcpSettings(settings)
        localState.update { current ->
            current.copy(mcpSelection = pruneMcpSelection(current.mcpSelection, settings.items))
        }
    }

    suspend fun submitMcpConfirmation(turnId: String, decision: String): String? {
        if (localState.value.sending) return "正在提交，请稍候。"
        return enqueueInternal(
            content = null,
            mcpConfirmationReply = McpConfirmationReply(turnId = turnId, decision = decision),
            clearPromptOnSuccess = false,
            reportWorkspaceFailure = false,
        )
    }

    suspend fun decideAgentMcpConfirmation(turnId: String, callId: String, decision: String): String? {
        val conversationId = uiState.value.selectedConversationId
        if (conversationId.isBlank()) return "当前对话不可用。"
        return mcpRepository.decideAgentConfirmation(conversationId, turnId, callId, decision)
            .fold(
                onSuccess = {
                    refreshAgentSessions()
                    workspaceRepository.bumpAgentConfirmationRevision()
                    null
                },
                onFailure = { err ->
                    if (err is ApiException && err.code == "MCP_CONFIRMATION_STALE") {
                        refreshAgentSessions()
                        workspaceRepository.bumpAgentConfirmationRevision()
                    }
                    err.message ?: "提交 MCP 确认失败，请重试。"
                },
            )
    }

    fun refreshAgentSessions() {
        agentManualRetry.update { it + 1 }
    }

    suspend fun loadAgentSessionsPage(before: String?): Result<AgentListPage> {
        val conversationId = uiState.value.selectedConversationId
        if (conversationId.isBlank()) return Result.failure(IllegalStateException("当前对话不可用。"))
        return workspaceRepository.listAgentSessions(conversationId, before = before)
    }

    suspend fun loadAgentThread(sessionId: String, before: String?, at: String?): Result<AgentActivityPage> {
        val conversationId = uiState.value.selectedConversationId
        if (conversationId.isBlank()) return Result.failure(IllegalStateException("当前对话不可用。"))
        return workspaceRepository.getAgentSession(conversationId, sessionId, before = before, at = at)
    }

    private suspend fun sendAgentInstruction(turnId: String) {
        val state = uiState.value
        val conversationId = state.selectedConversationId
        if (conversationId.isBlank() || localState.value.sending) return
        val content = state.prompt.trim()
        if (content.isEmpty()) return
        val previous = pendingInstruction
        val operationId = if (previous?.turnId == turnId && previous.content == content) {
            previous.operationId
        } else {
            idempotencyKeyGenerator.next()
        }
        pendingInstruction = PendingAgentInstruction(turnId, content, operationId)
        cancelVoiceInput(silent = true)
        localState.update { it.copy(sending = true, workspaceFailure = null) }
        workspaceRepository.submitAgentInstruction(conversationId, turnId, operationId, content)
            .onSuccess {
                if (pendingInstruction?.operationId == operationId) {
                    pendingInstruction = null
                    localState.update { current ->
                        current.copy(
                            sending = false,
                            prompt = if (current.prompt.trim() == content) "" else current.prompt,
                            workspaceFailure = null,
                        )
                    }
                } else {
                    localState.update { it.copy(sending = false, workspaceFailure = null) }
                }
            }
            .onFailure { err ->
                localState.update {
                    it.copy(
                        sending = false,
                        workspaceFailure = err.message ?: "指令未获确认，请重试。",
                    )
                }
                if (err is ApiException && err.code == "AGENT_INPUT_CLOSED") {
                    workspaceRepository.requestResync()
                }
            }
    }

    fun retryMcpTurn(turnId: String) {
        val state = uiState.value
        val original = state.detail?.messages
            ?.firstOrNull { it.role == "user" && it.turnId == turnId }
            ?: return
        val attachmentWarning = if (!original.attachments.isNullOrEmpty()) {
            "请重新添加原问题的附件后发送。"
        } else {
            null
        }
        localState.update { current ->
            current.copy(
                prompt = original.content,
                workspaceFailure = attachmentWarning,
                composerFocusNonce = current.composerFocusNonce + 1,
            )
        }
    }

    fun updateUnreadAnnouncements(hasUnread: Boolean) {
        workspaceRepository.setHasUnreadAnnouncements(hasUnread)
    }

    private suspend fun enqueueInternal(
        content: String?,
        attachmentIds: List<String> = emptyList(),
        retryOf: String? = null,
        followUpFromMessageId: String? = null,
        exportRequest: ExportRequest? = null,
        skillId: String? = null,
        clarificationReply: ClarificationReply? = null,
        transformConfirm: TransformConfirm? = null,
        mcpConfirmationReply: McpConfirmationReply? = null,
        clearPromptOnSuccess: Boolean,
        reportWorkspaceFailure: Boolean = true,
        onResult: ((Throwable?) -> Unit)? = null,
    ): String? {
        val state = uiState.value
        val model = state.currentModel ?: return "请先选择可用模型。"
        val effectiveMode = resolveThinkingMode(model, state.thinkingMode)
        val effectiveEffort = resolveThinkingEffort(model, effectiveMode, state.thinkingEffort)
        val attachMcpSelection = clarificationReply == null &&
            transformConfirm == null &&
            mcpConfirmationReply == null &&
            state.mcpAvailable
        val mcpMode = if (attachMcpSelection) state.mcpSelection.mode.wireName else null
        val mcpConnectionIds = if (attachMcpSelection && state.mcpSelection.mode == McpMode.MANUAL) {
            state.mcpSelection.connectionIds
        } else {
            null
        }

        cancelVoiceInput(silent = true)
        localState.update { it.copy(sending = true, workspaceFailure = null) }
        val result = workspaceRepository.enqueueTurn(
            conversationId = state.selectedConversationId,
            content = content,
            model = model,
            thinkingMode = effectiveMode,
            thinkingEffort = effectiveEffort,
            attachmentIds = attachmentIds,
            retryOf = retryOf,
            followUpFromMessageId = followUpFromMessageId,
            exportRequest = exportRequest,
            skillId = skillId,
            clarificationReply = clarificationReply,
            transformConfirm = transformConfirm,
            mcpMode = mcpMode,
            mcpConnectionIds = mcpConnectionIds,
            mcpConfirmationReply = mcpConfirmationReply,
            projectId = state.draftProjectId,
        )
        return result.fold(
            onSuccess = {
                if (clearPromptOnSuccess) {
                    clearDraftAttachments(discardRemote = false)
                }
                localState.update {
                    it.copy(
                        sending = false,
                        prompt = if (clearPromptOnSuccess) "" else it.prompt,
                        replyToClarificationTurnId = "",
                        workspaceFailure = null,
                    )
                }
                onResult?.invoke(null)
                null
            },
            onFailure = { err ->
                val message = if (err is ApiException && err.isPriceChanged) {
                    err.message.ifBlank { "模型价格已更新，已刷新最新报价，请重新确认后发送。" }
                } else {
                    err.message ?: "发送未获确认，请重试。"
                }
                localState.update {
                    it.copy(
                        sending = false,
                        workspaceFailure = if (reportWorkspaceFailure) message else it.workspaceFailure,
                    )
                }
                if (err is ApiException && err.isPriceChanged) {
                    _snackbarEvents.tryEmit("模型报价已刷新，请确认后重发")
                }
                onResult?.invoke(err)
                message
            },
        )
    }
}
