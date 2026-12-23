package com.personalagent.feature.chat

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.automirrored.outlined.ReceiptLong
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.Campaign
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.SmartToy
import androidx.compose.material.icons.outlined.TableChart
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.BrandMark
import com.personalagent.core.designsystem.components.ConnectionDot
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AgentThreadTarget
import com.personalagent.core.model.AppChangelogRelease
import com.personalagent.core.model.AppDeepLink
import com.personalagent.core.model.Artifact
import com.personalagent.core.model.Attachment
import com.personalagent.core.model.DocumentLocation
import com.personalagent.core.model.DocumentLocationParser
import com.personalagent.core.model.EmailActionDraft
import com.personalagent.core.model.EmailAttachmentFile
import com.personalagent.core.model.ExportFormatLabels
import com.personalagent.core.model.FileReaderTarget
import com.personalagent.core.model.Message
import com.personalagent.core.model.SKILL_COMMAND_PREFIX
import com.personalagent.core.model.SkillDraft
import com.personalagent.core.model.ThemePreference
import com.personalagent.core.model.WebSource
import com.personalagent.core.model.resolveFileReaderFormat
import com.personalagent.core.network.DownloadedFileResult
import com.personalagent.core.network.MailboxRepository
import com.personalagent.core.network.SyncConnectionState
import com.personalagent.core.ui.FileTypeBadge
import com.personalagent.core.ui.MarkdownContent
import com.personalagent.core.ui.filePresentation
import com.personalagent.core.ui.fileSizeLabel
import com.personalagent.feature.billing.AnswerBillSheet
import com.personalagent.feature.billing.TurnBillingScope
import com.personalagent.feature.billing.WalletSheet
import com.personalagent.feature.composer.ComposerBar
import com.personalagent.feature.composer.MAX_DRAFT_ATTACHMENTS
import com.personalagent.feature.composer.SpeechPhase
import com.personalagent.feature.conversations.CloudProjectDrawer
import com.personalagent.core.model.ProjectSource
import com.personalagent.feature.conversations.ConversationDrawerContent
import com.personalagent.feature.conversations.ConversationPermanentSidebar
import com.personalagent.feature.documents.ConversationDetailsSheet
import com.personalagent.feature.documents.ConversationDetailsTab
import com.personalagent.feature.documents.FileLibraryScreen
import com.personalagent.feature.documents.InAppFileReaderDialog
import com.personalagent.feature.documents.TransformDraftCard
import com.personalagent.feature.documents.WebSnapshotSheet
import com.personalagent.feature.profile.AnnouncementsScreen
import com.personalagent.feature.profile.ChangelogScreen
import com.personalagent.feature.profile.MailboxSettingsScreen
import com.personalagent.feature.profile.McpConnectionsScreen
import com.personalagent.feature.profile.PreferencesSheet
import com.personalagent.feature.profile.ProfileEditSheet
import com.personalagent.feature.profile.QqSessionsScreen
import com.personalagent.feature.profile.QqSettingsSheet
import com.personalagent.feature.profile.SettingsScreen
import com.personalagent.feature.sharing.ConversationShareSheet
import com.personalagent.feature.skills.SkillMarketScreen
import com.personalagent.feature.tasks.InConversationTaskContext
import com.personalagent.feature.tasks.ScheduledTaskFormSheet
import com.personalagent.feature.tasks.ScheduledTasksScreen
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private data class StarterPrompt(
    val icon: ImageVector,
    val title: String,
    val description: String,
    val text: String,
)

private data class WebSnapshotTarget(
    val conversationId: String,
    val turnId: String,
    val source: WebSource,
)

private val STARTER_PROMPTS = listOf(
    StarterPrompt(
        icon = Icons.Outlined.TableChart,
        title = "整理与核对表格",
        description = "上传 Excel 或 CSV，梳理异常并输出标准文件",
        text = "帮我分析上传表格中的关键指标，并指出可能存在的异常或重复项。",
    ),
    StarterPrompt(
        icon = Icons.Outlined.Public,
        title = "联网深度调研",
        description = "检索公开资料并附带可核验网页快照引用",
        text = "请帮我联网调研最新动态，整理成结构化要点并附上来源链接。",
    ),
    StarterPrompt(
        icon = Icons.Outlined.AutoAwesome,
        title = "调用或创建技能",
        description = "复用已有工作流，或把常用步骤沉淀成技能",
        text = "$SKILL_COMMAND_PREFIX ",
    ),
    StarterPrompt(
        icon = Icons.Outlined.CalendarMonth,
        title = "规划定期报告",
        description = "按日历或固定周期自动执行并生成汇报",
        text = "帮我规划一个每日早报任务，聚焦我关注的技术和行业进展。",
    ),
)

@Composable
fun ChatWorkspaceScreen(
    accountId: String,
    selfServiceEnabled: Boolean,
    themePreference: ThemePreference,
    currentVersionName: String,
    currentVersionCode: Int,
    changelogReleases: List<AppChangelogRelease>,
    checkingUpdate: Boolean,
    updateStatusLabel: String? = null,
    signingOut: Boolean,
    isTopRoute: Boolean = true,
    onSelectTheme: (ThemePreference) -> Unit,
    onChangePassword: () -> Unit,
    onCheckUpdate: () -> Unit,
    onSignOut: () -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onShowSnackbar: (String) -> Unit,
    pendingDeepLink: AppDeepLink? = null,
    onConsumeDeepLink: () -> Unit = {},
    viewModel: ChatViewModel = hiltViewModel(),
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val cloudProjects by viewModel.projects.collectAsStateWithLifecycle()
    val projectRevision by viewModel.projectRevision.collectAsStateWithLifecycle()
    var projectPanel by remember { mutableStateOf<ProjectPanel?>(null) }
    val currentProjectId = if (state.selectedConversationId.isBlank()) state.draftProjectId
        else state.conversations.firstOrNull { it.id == state.selectedConversationId }?.projectId
    val currentProject = cloudProjects.firstOrNull { it.id == currentProjectId }
    val drawerState = rememberDrawerState(initialValue = DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val colors = PaTheme.colors

    var workspacePage by rememberSaveable { mutableStateOf(WorkspacePage.CHAT) }
    var mcpReturnPage by rememberSaveable { mutableStateOf(WorkspacePage.CHAT) }
    var mcpTargetConnectionId by remember { mutableStateOf<String?>(null) }
    var mcpConfirmationReloadKey by remember { mutableIntStateOf(0) }
    var lastBackExitPromptAtMs by remember { mutableLongStateOf(0L) }
    var detailsSheetOpen by remember { mutableStateOf(false) }
    var detailsSheetTab by remember { mutableStateOf(ConversationDetailsTab.FILES) }
    var detailsTarget by remember { mutableStateOf<DocumentLocation?>(null) }
    var detailsAgentTarget by remember { mutableStateOf<AgentThreadTarget?>(null) }
    var pendingAgentMcpCount by remember(state.selectedConversationId, state.instructionTurnId) { mutableIntStateOf(0) }
    var agentMcpOpenNonce by remember(state.selectedConversationId, state.instructionTurnId) { mutableIntStateOf(0) }
    var readerTarget by remember { mutableStateOf<FileReaderTarget?>(null) }
    var snapshotTarget by remember { mutableStateOf<WebSnapshotTarget?>(null) }
    var shareSheetOpen by remember { mutableStateOf(false) }
    var createTaskInConversation by remember { mutableStateOf(false) }
    var inspectingBillId by remember { mutableStateOf<String?>(null) }
    var inspectingTurnBilling by remember { mutableStateOf<TurnBillingScope?>(null) }
    var profileSheetOpen by remember { mutableStateOf(false) }
    var preferencesSheetOpen by remember { mutableStateOf(false) }
    var qqSettingsSheetOpen by remember { mutableStateOf(false) }
    var walletSheetOpen by remember { mutableStateOf(false) }
    var locateRequestId by remember { mutableStateOf<String?>(null) }
    var highlightedMessageId by remember { mutableStateOf<String?>(null) }

    val filePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        if (uris.isNotEmpty()) viewModel.addDraftAttachments(uris)
    }

    val photoPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickMultipleVisualMedia(MAX_DRAFT_ATTACHMENTS),
    ) { uris ->
        if (uris.isNotEmpty()) viewModel.addDraftAttachments(uris)
    }

    val audioPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) viewModel.startVoiceRecording() else viewModel.onVoicePermissionDenied()
    }

    DisposableEffect(Unit) {
        onDispose { viewModel.cancelVoiceInput(silent = true) }
    }

    LaunchedEffect(Unit) {
        viewModel.snackbarEvents.collect { msg ->
            onShowSnackbar(msg)
        }
    }

    LaunchedEffect(highlightedMessageId) {
        if (highlightedMessageId != null) {
            delay(1_800L)
            highlightedMessageId = null
        }
    }

    LaunchedEffect(workspacePage, drawerState.isOpen) {
        lastBackExitPromptAtMs = 0L
    }

    LaunchedEffect(pendingDeepLink) {
        val link = pendingDeepLink ?: return@LaunchedEffect
        workspacePage = WorkspacePage.CHAT
        shareSheetOpen = false
        createTaskInConversation = false
        when (link) {
            is AppDeepLink.Conversation -> {
                detailsSheetOpen = false
                detailsTarget = null
                detailsAgentTarget = null
                inspectingBillId = null
                inspectingTurnBilling = null
                viewModel.selectConversation(link.conversationId)
            }
            is AppDeepLink.DocumentTarget -> {
                viewModel.selectConversation(link.location.conversationId)
                detailsTarget = link.location
                detailsAgentTarget = null
                detailsSheetTab = ConversationDetailsTab.FILES
                detailsSheetOpen = true
            }
        }
        onConsumeDeepLink()
    }

    fun requestVoiceStart() {
        val granted = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            viewModel.startVoiceRecording()
        } else {
            audioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    fun handleDocumentLink(rawUrl: String) {
        val parsed = DocumentLocationParser.parseUrl(rawUrl)
        if (parsed == null) {
            viewModel.notifyMessage("无法解析文档位置链接。")
            return
        }
        if (parsed.conversationId != state.selectedConversationId) {
            viewModel.selectConversation(parsed.conversationId)
        }
        detailsTarget = parsed
        detailsAgentTarget = null
        detailsSheetTab = ConversationDetailsTab.FILES
        detailsSheetOpen = true
    }

    fun handleDownloadFile(
        conversationId: String,
        fileId: String,
        fileName: String,
        preferredMimeType: String? = null,
    ) {
        viewModel.downloadConversationFile(conversationId, fileId, fileName, preferredMimeType) { downloaded ->
            if (!openDownloadedFile(context, downloaded)) {
                viewModel.notifyMessage("已保存到下载目录：${downloaded.displayName}，未找到可打开此格式的应用")
            }
        }
    }

    fun openMcpSettings(returnPage: WorkspacePage, connectionId: String? = null) {
        mcpReturnPage = returnPage
        mcpTargetConnectionId = connectionId
        workspacePage = WorkspacePage.MCP
    }

    val startConversation: (String?) -> Unit = { projectId ->
        workspacePage = WorkspacePage.CHAT
        detailsSheetOpen = false
        detailsTarget = null
        detailsAgentTarget = null
        inspectingBillId = null
        inspectingTurnBilling = null
        snapshotTarget = null
        shareSheetOpen = false
        createTaskInConversation = false
        viewModel.startNewConversation(projectId)
    }
    val onNewConversationAction: () -> Unit = { startConversation(null) }
    val onSelectConversationAction: (String) -> Unit = { id ->
        workspacePage = WorkspacePage.CHAT
        detailsSheetOpen = false
        detailsTarget = null
        detailsAgentTarget = null
        inspectingBillId = null
        inspectingTurnBilling = null
        snapshotTarget = null
        shareSheetOpen = false
        createTaskInConversation = false
        viewModel.selectConversation(id)
    }

    fun openProjectSource(conversationId: String, messageId: String?) {
        projectPanel = null
        onSelectConversationAction(conversationId)
        if (messageId != null) {
            locateRequestId = messageId
            highlightedMessageId = messageId
        }
    }

    val cloudDrawer = CloudProjectDrawer(
        projects = cloudProjects,
        create = { projectPanel = ProjectPanel.Settings(null) },
        settings = { projectPanel = ProjectPanel.Settings(it) },
        memories = { projectPanel = ProjectPanel.Memories(it) },
        newConversation = { startConversation(it) },
        move = { projectPanel = ProjectPanel.Move(it) },
        switchReference = { conversation ->
            scope.launch {
                viewModel.changeProjectReference(conversation)
                    .onSuccess { onShowSnackbar(if (conversation.projectReferenceEnabled) "已关闭项目引用" else "已允许项目引用") }
                    .onFailure { onShowSnackbar(it.message ?: "引用设置保存失败，请重试。") }
            }
        },
        search = viewModel::searchCloudHistory,
        openSearchHit = { openProjectSource(it.conversationId, it.messageId) },
    )

    @Composable
    fun WorkspaceMainPane(showDrawerButton: Boolean, isWide: Boolean) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.canvas)
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            when (workspacePage) {
                WorkspacePage.FILES -> {
                    FileLibraryScreen(
                        documentRepository = viewModel.documentRepository,
                        onOpenReader = { target -> readerTarget = target },
                        onDownloadFile = { file ->
                            handleDownloadFile(
                                conversationId = file.conversationId,
                                fileId = file.id,
                                fileName = file.name,
                                preferredMimeType = file.contentType,
                            )
                        },
                        onOpenConversation = { convId, msgId, agentSource ->
                            workspacePage = WorkspacePage.CHAT
                            viewModel.selectConversation(convId)
                            val sourceSessionId = agentSource?.sessionId?.takeIf { it.isNotBlank() }
                            if (sourceSessionId != null) {
                                detailsTarget = null
                                detailsAgentTarget = AgentThreadTarget(
                                    sessionId = sourceSessionId,
                                    activityId = agentSource.activityId,
                                )
                                detailsSheetTab = ConversationDetailsTab.AGENTS
                                detailsSheetOpen = true
                            } else {
                                detailsSheetOpen = false
                                detailsAgentTarget = null
                                val targetMsgId = msgId?.takeIf { it.isNotBlank() }
                                    ?: agentSource?.messageId?.takeIf { it.isNotBlank() }
                                if (targetMsgId != null) {
                                    locateRequestId = targetMsgId
                                    highlightedMessageId = targetMsgId
                                }
                            }
                        },
                        onToast = viewModel::notifyMessage,
                        onBack = { workspacePage = WorkspacePage.CHAT },
                    )
                }

                WorkspacePage.SKILLS -> {
                    SkillMarketScreen(
                        skillMarketRepository = viewModel.skillMarketRepository,
                        onSkillsChanged = viewModel::refreshSkills,
                        onToast = viewModel::notifyMessage,
                        onBack = { workspacePage = WorkspacePage.CHAT },
                    )
                }

                WorkspacePage.TASKS -> {
                    ScheduledTasksScreen(
                        conversations = state.conversations,
                        models = state.models,
                        preferredModelId = state.selectedModelId,
                        tasksRepository = viewModel.scheduledTasksRepository,
                        onOpenConversation = { convId, msgId ->
                            workspacePage = WorkspacePage.CHAT
                            viewModel.selectConversation(convId)
                            if (!msgId.isNullOrBlank()) {
                                locateRequestId = msgId
                                highlightedMessageId = msgId
                            }
                        },
                        onToast = viewModel::notifyMessage,
                        onBack = { workspacePage = WorkspacePage.CHAT },
                    )
                }

                WorkspacePage.QQ -> {
                    QqSessionsScreen(
                        profileRepository = viewModel.profileAndImRepository,
                        onBack = { workspacePage = WorkspacePage.CHAT },
                    )
                }

                WorkspacePage.ANNOUNCEMENTS -> {
                    AnnouncementsScreen(
                        profileRepository = viewModel.profileAndImRepository,
                        onUnreadChanged = viewModel::updateUnreadAnnouncements,
                        onBack = { workspacePage = WorkspacePage.CHAT },
                    )
                }

                WorkspacePage.SETTINGS -> {
                    SettingsScreen(
                        displayName = state.profile?.nickname.orEmpty(),
                        accountId = accountId,
                        avatarUrl = state.profile?.avatarUrl.orEmpty(),
                        walletEnabled = state.billingCapabilities.wallet,
                        mcpAvailable = state.mcpAvailable,
                        mcpEnabledCount = state.mcpEnabledCount,
                        selfServiceEnabled = selfServiceEnabled,
                        themePreference = themePreference,
                        currentVersionName = currentVersionName,
                        currentVersionCode = currentVersionCode,
                        latestChangelogVersion = changelogReleases.firstOrNull()?.versionName,
                        checkingUpdate = checkingUpdate,
                        updateStatusLabel = updateStatusLabel,
                        signingOut = signingOut,
                        onSelectTheme = onSelectTheme,
                        onOpenProfile = { profileSheetOpen = true },
                        onOpenPreferences = { preferencesSheetOpen = true },
                        onOpenMailboxSettings = { workspacePage = WorkspacePage.MAILBOXES },
                        onOpenQqSettings = { qqSettingsSheetOpen = true },
                        onOpenMcpSettings = { openMcpSettings(WorkspacePage.SETTINGS) },
                        onOpenWallet = { walletSheetOpen = true },
                        onChangePassword = onChangePassword,
                        onOpenChangelog = { workspacePage = WorkspacePage.CHANGELOG },
                        onCheckUpdate = onCheckUpdate,
                        onSignOut = onSignOut,
                        onBack = { workspacePage = WorkspacePage.CHAT },
                    )
                }

                WorkspacePage.MAILBOXES -> {
                    MailboxSettingsScreen(
                        mailboxRepository = viewModel.mailboxRepository,
                        onToast = viewModel::notifyMessage,
                        onBack = { workspacePage = WorkspacePage.SETTINGS },
                    )
                }

                WorkspacePage.MCP -> {
                    McpConnectionsScreen(
                        mcpRepository = viewModel.mcpRepository,
                        initialTargetConnectionId = mcpTargetConnectionId,
                        onSettingsChanged = { settings ->
                            viewModel.onMcpSettingsUpdated(settings)
                            mcpConfirmationReloadKey++
                        },
                        onToast = viewModel::notifyMessage,
                        onBack = {
                            mcpTargetConnectionId = null
                            workspacePage = mcpReturnPage
                        },
                    )
                }

                WorkspacePage.CHANGELOG -> {
                    ChangelogScreen(
                        releases = changelogReleases,
                        currentVersionName = currentVersionName,
                        currentVersionCode = currentVersionCode,
                        checkingUpdate = checkingUpdate,
                        updateStatusLabel = updateStatusLabel,
                        onCheckUpdate = onCheckUpdate,
                        onBack = { workspacePage = WorkspacePage.SETTINGS },
                    )
                }

                WorkspacePage.CHAT -> {
                    WorkspaceTopBar(
                        title = state.detail?.conversation?.title
                            ?: if (state.selectedConversationId.isNotBlank()) "云端对话" else "新对话",
                        archived = state.detail?.conversation?.archived == true,
                        showDrawerButton = showDrawerButton,
                        showDetailsButton = state.selectedConversationId.isNotBlank(),
                        showShareButton = state.detail != null,
                        showScheduleButton = state.scheduledTasksEnabled &&
                            state.detail != null &&
                            state.detail?.conversation?.archived != true,
                        activeAgentCount = state.activeAgents.size,
                        connectionState = state.connectionState,
                        hasUnreadAnnouncements = state.hasUnreadAnnouncements,
                        onOpenDrawer = { scope.launch { drawerState.open() } },
                        onClickConnection = {
                            if (state.connectionState != SyncConnectionState.CONNECTED) {
                                viewModel.requestResync()
                            }
                        },
                        onOpenAgents = {
                            detailsTarget = null
                            detailsAgentTarget = null
                            detailsSheetTab = ConversationDetailsTab.AGENTS
                            detailsSheetOpen = true
                        },
                        onOpenShare = { shareSheetOpen = true },
                        onCreateSchedule = { createTaskInConversation = true },
                        onOpenDetails = {
                            detailsTarget = null
                            detailsAgentTarget = null
                            detailsSheetTab = ConversationDetailsTab.FILES
                            detailsSheetOpen = true
                        },
                        onOpenAnnouncements = { workspacePage = WorkspacePage.ANNOUNCEMENTS },
                    )

                    HorizontalDivider(color = colors.divider)
                    currentProject?.let { project ->
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(project.name + if (project.archived) "（已归档）" else "",
                                modifier = Modifier.weight(1f), color = colors.secondary)
                            PaSecondaryButton("项目记忆", onClick = { projectPanel = ProjectPanel.Memories(project) })
                        }
                    }

                    val contentModifier = if (isWide) {
                        Modifier
                            .fillMaxWidth()
                            .widthIn(max = 860.dp)
                            .align(Alignment.CenterHorizontally)
                    } else {
                        Modifier.fillMaxWidth()
                    }

                    val bannerError = state.workspaceFailure ?: state.syncError
                    if (!bannerError.isNullOrBlank()) {
                        PaBanner(
                            text = bannerError,
                            tone = BannerTone.Error,
                            modifier = contentModifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }

                    Box(modifier = Modifier.weight(1f).then(contentModifier)) {
                        when {
                            state.selectedConversationId.isBlank() -> {
                                WelcomeView(
                                    onSelectStarter = viewModel::selectStarterPrompt,
                                )
                            }
                            state.detail == null && state.detailLoading -> {
                                Box(
                                    modifier = Modifier.fillMaxSize(),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Column(
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        CircularProgressIndicator(
                                            color = colors.ink,
                                            strokeWidth = 2.dp,
                                            modifier = Modifier.size(26.dp),
                                        )
                                        Text(
                                            text = "正在加载对话…",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.secondary,
                                        )
                                    }
                                }
                            }
                            state.detail == null && !state.detailError.isNullOrBlank() -> {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .padding(24.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Column(
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Text(
                                            text = state.detailError!!,
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = colors.danger,
                                        )
                                        PaSecondaryButton(
                                            text = "重试加载",
                                            onClick = viewModel::retryLoadDetail,
                                        )
                                    }
                                }
                            }
                            else -> {
                                MessageStreamList(
                                    conversationId = state.selectedConversationId,
                                    messages = state.detail?.messages.orEmpty(),
                                    unreadResultMessageId = state.unreadResultMessageId,
                                    locateRequestId = locateRequestId,
                                    highlightedMessageId = highlightedMessageId,
                                    onLocateConsumed = { locateRequestId = null },
                                    onSaveProjectMemory = currentProject?.takeUnless { it.archived }?.let { project ->
                                        { message ->
                                            projectPanel = ProjectPanel.Save(project,
                                                ProjectSource(project.id, conversationId = state.selectedConversationId, messageId = message.id),
                                                message.content)
                                        }
                                    },
                                    onOpenProjectSource = { source ->
                                        if (source.conversationId != null) openProjectSource(source.conversationId.orEmpty(), source.messageId)
                                        else cloudProjects.firstOrNull { it.id == source.projectId }?.let {
                                            projectPanel = ProjectPanel.Memories(it)
                                        }
                                    },
                                    drawerOpen = projectPanel != null || (!isWide && drawerState.isOpen) ||
                                        detailsSheetOpen ||
                                        readerTarget != null ||
                                        snapshotTarget != null ||
                                        shareSheetOpen ||
                                        inspectingBillId != null ||
                                        inspectingTurnBilling != null,
                                    canRetry = state.canRetry,
                                    exportFormats = state.activeExportFormats,
                                    followUpMessageId = state.followUpMessage?.id,
                                    canSendFollowUp = state.canSendFollowUp,
                                    savingSkillTurnIds = state.savingSkillTurnIds,
                                    savedSkillTurnIds = state.savedSkillTurnIds,
                                    onMarkResultRead = viewModel::markResultRead,
                                    onRetryTurn = viewModel::retryTurn,
                                    onExportReply = viewModel::exportReply,
                                    onSelectFollowUp = viewModel::sendFollowUpQuestion,
                                    onSaveSkillDraft = viewModel::saveSkillDraft,
                                    onConfirmTransform = viewModel::confirmTransform,
                                    mailboxRepository = viewModel.mailboxRepository,
                                    onEmailDraftUpdated = viewModel::applyEmailDraftUpdate,
                                    onOpenMcpSettings = { connectionId ->
                                        openMcpSettings(WorkspacePage.CHAT, connectionId)
                                    },
                                    onRetryMcp = viewModel::retryMcpTurn,
                                    onOpenExternalUrl = onOpenExternalUrl,
                                    onOpenWebSnapshot = { message, src ->
                                        snapshotTarget = WebSnapshotTarget(
                                            conversationId = message.sourceConversationId ?: state.selectedConversationId,
                                            turnId = message.turnId,
                                            source = src,
                                        )
                                    },
                                    onOpenDocumentLink = ::handleDocumentLink,
                                    onOpenAttachment = { attachment ->
                                        if (resolveFileReaderFormat(attachment.name) != null) {
                                            readerTarget = FileReaderTarget(
                                                conversationId = state.selectedConversationId,
                                                fileId = attachment.id,
                                                fileName = attachment.name,
                                            )
                                        } else if (attachment.previewable == true) {
                                            detailsTarget = DocumentLocation(
                                                conversationId = state.selectedConversationId,
                                                attachmentId = attachment.id,
                                            )
                                            detailsSheetOpen = true
                                        } else {
                                            handleDownloadFile(
                                                state.selectedConversationId,
                                                attachment.id,
                                                attachment.name,
                                            )
                                        }
                                    },
                                    onOpenArtifact = { artifact ->
                                        if (resolveFileReaderFormat(artifact.name, artifact.format) != null) {
                                            readerTarget = FileReaderTarget(
                                                conversationId = state.selectedConversationId,
                                                fileId = artifact.id,
                                                fileName = artifact.name,
                                                size = artifact.size,
                                                contentType = artifact.contentType,
                                                format = artifact.format,
                                            )
                                        } else {
                                            handleDownloadFile(
                                                state.selectedConversationId,
                                                artifact.id,
                                                artifact.name,
                                                artifact.contentType,
                                            )
                                        }
                                    },
                                    onDownloadArtifact = { artifact ->
                                        handleDownloadFile(
                                            state.selectedConversationId,
                                            artifact.id,
                                            artifact.name,
                                            artifact.contentType,
                                        )
                                    },
                                    onOpenEmailAttachment = { targetConversationId, file ->
                                        if (resolveFileReaderFormat(file.name) != null) {
                                            readerTarget = FileReaderTarget(
                                                conversationId = targetConversationId,
                                                fileId = file.id,
                                                fileName = file.name,
                                                size = file.size,
                                                contentType = file.contentType,
                                            )
                                        } else if (file.previewable == true) {
                                            detailsTarget = DocumentLocation(
                                                conversationId = targetConversationId,
                                                attachmentId = file.id,
                                            )
                                            detailsSheetTab = ConversationDetailsTab.FILES
                                            detailsSheetOpen = true
                                        } else {
                                            handleDownloadFile(
                                                targetConversationId,
                                                file.id,
                                                file.name,
                                                file.contentType.ifBlank { null },
                                            )
                                        }
                                    },
                                    onDownloadEmailAttachment = { targetConversationId, file ->
                                        handleDownloadFile(
                                            targetConversationId,
                                            file.id,
                                            file.name,
                                            file.contentType.ifBlank { null },
                                        )
                                    },
                                    onOpenBill = { billId ->
                                        inspectingTurnBilling = null
                                        inspectingBillId = billId
                                    },
                                    onOpenTurnBill = { turnId ->
                                        inspectingBillId = null
                                        inspectingTurnBilling = TurnBillingScope(
                                            conversationId = state.selectedConversationId,
                                            turnId = turnId,
                                        )
                                    },
                                    onOpenAgentThread = { sessionId ->
                                        detailsTarget = null
                                        detailsAgentTarget = AgentThreadTarget(sessionId = sessionId)
                                        detailsSheetTab = ConversationDetailsTab.AGENTS
                                        detailsSheetOpen = true
                                    },
                                    onToast = viewModel::notifyMessage,
                                )
                            }
                        }
                    }

                    val activeClarification = state.activeClarification
                    if (activeClarification?.clarification != null) {
                        ClarificationBarAndSheet(
                            turnId = activeClarification.turnId,
                            clarification = activeClarification.clarification!!,
                            autoOpen = activeClarification == state.latestAssistant &&
                                (isWide || !drawerState.isOpen) &&
                                !detailsSheetOpen &&
                                snapshotTarget == null &&
                                !shareSheetOpen &&
                                !createTaskInConversation,
                            available = state.canRetry,
                            typingInChat = state.replyToClarificationTurnId == activeClarification.turnId,
                            onEnterChatReply = { viewModel.enterClarificationChatReply(activeClarification.turnId) },
                            onExitChatReply = viewModel::exitClarificationChatReply,
                            onSubmitAnswers = { answers ->
                                viewModel.submitClarificationAnswers(activeClarification.turnId, answers)
                            },
                            modifier = contentModifier,
                        )
                    }

                    val pendingMcpConfirmation = state.pendingMcpConfirmation
                    if (pendingMcpConfirmation != null && state.selectedConversationId.isNotBlank()) {
                        McpConfirmationBarAndSheet(
                            conversationId = state.selectedConversationId,
                            turnId = pendingMcpConfirmation.turnId,
                            reloadKey = mcpConfirmationReloadKey,
                            mcpRepository = viewModel.mcpRepository,
                            autoOpen = (isWide || !drawerState.isOpen) &&
                                activeClarification == null &&
                                !detailsSheetOpen &&
                                readerTarget == null &&
                                snapshotTarget == null &&
                                !shareSheetOpen &&
                                !createTaskInConversation,
                            available = state.canRetry,
                            onDecide = { decision ->
                                viewModel.submitMcpConfirmation(pendingMcpConfirmation.turnId, decision)
                            },
                            modifier = contentModifier,
                        )
                    }

                    val instructionTurnId = state.instructionTurnId
                    if (!instructionTurnId.isNullOrBlank() && state.selectedConversationId.isNotBlank()) {
                        AgentMcpConfirmationsPanel(
                            conversationId = state.selectedConversationId,
                            turnId = instructionTurnId,
                            revision = state.agentConfirmationRevision,
                            mcpRepository = viewModel.mcpRepository,
                            expandRequestNonce = agentMcpOpenNonce,
                            onPendingCountChanged = { pendingAgentMcpCount = it },
                            onDecide = { callId, decision ->
                                viewModel.decideAgentMcpConfirmation(instructionTurnId, callId, decision)
                            },
                            modifier = contentModifier,
                        )
                    }

                    if (state.detail?.scheduledExecution != true) {
                        val inInstructionMode = !instructionTurnId.isNullOrBlank()
                        ComposerBar(
                            prompt = state.prompt,
                            onPromptChange = viewModel::updatePrompt,
                            models = state.models,
                            selectedModelId = state.selectedModelId,
                            currentModel = state.currentModel,
                            thinkingMode = state.thinkingMode,
                            thinkingEffort = state.thinkingEffort,
                            skills = state.skills,
                            draftAttachments = state.draftAttachments,
                            speechState = state.speechState,
                            sending = state.sending,
                            canSend = if (inInstructionMode) state.canSendInstruction else state.canSend && currentProject?.archived != true,
                            stopping = state.activeTurn != null && state.stoppingTurnId == state.activeTurn?.turnId,
                            replyingToClarification = activeClarification != null &&
                                state.replyToClarificationTurnId == activeClarification.turnId,
                            instructionMode = inInstructionMode,
                            mcpAvailable = state.mcpAvailable,
                            mcpSelection = state.mcpSelection,
                            mcpConnections = state.mcpConnections,
                            focusRequestNonce = state.composerFocusNonce,
                            onChangeMcpSelection = viewModel::updateMcpSelection,
                            onManageMcpConnections = { openMcpSettings(WorkspacePage.CHAT) },
                            onSelectModel = viewModel::selectModel,
                            onSelectThinkingMode = viewModel::selectThinkingMode,
                            onSelectThinkingEffort = viewModel::selectThinkingEffort,
                            onRefreshModels = viewModel::refreshModels,
                            onSend = viewModel::sendPrompt,
                            onStop = if (state.activeTurn != null && state.activeTurn?.scheduledRunId.isNullOrBlank()) {
                                viewModel::stopActiveTurn
                            } else {
                                null
                            },
                            onPickFiles = { filePicker.launch(arrayOf("*/*")) },
                            onPickPhotos = {
                                photoPicker.launch(
                                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                )
                            },
                            onRetryAttachment = viewModel::retryDraftAttachment,
                            onRemoveAttachment = viewModel::removeDraftAttachment,
                            onStartVoice = ::requestVoiceStart,
                            onFinishVoice = viewModel::finishVoiceRecording,
                            onCancelVoice = { viewModel.cancelVoiceInput(silent = false) },
                            onDismissVoiceStatus = viewModel::dismissVoiceStatus,
                            contextUsageButton = {
                                ContextUsageRingButton(
                                    model = state.currentModel,
                                    messages = state.detail?.messages.orEmpty(),
                                    prompt = state.prompt,
                                    hasAttachments = state.draftAttachments.isNotEmpty(),
                                )
                            },
                            modifier = contentModifier,
                        )
                    }
                }
            }
        }
    }

    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val isWideLayout = maxWidth >= 840.dp
        val replyingToClarification = state.activeClarification != null &&
            state.replyToClarificationTurnId == state.activeClarification?.turnId

        BackHandler(enabled = isTopRoute) {
            val nowMs = SystemClock.elapsedRealtime()
            val action = resolveWorkspaceBackAction(
                state = WorkspaceBackState(
                    page = workspacePage,
                    isWideLayout = isWideLayout,
                    drawerOpen = !isWideLayout && drawerState.isOpen,
                    voiceRecordingActive = state.speechState.phase == SpeechPhase.RECORDING,
                    replyingToClarification = replyingToClarification,
                    mcpReturnPage = mcpReturnPage,
                ),
                nowMs = nowMs,
                lastExitPromptAtMs = lastBackExitPromptAtMs,
            )
            when (action) {
                WorkspaceBackAction.CloseDrawer -> {
                    lastBackExitPromptAtMs = 0L
                    scope.launch { drawerState.close() }
                }
                is WorkspaceBackAction.NavigateToPage -> {
                    lastBackExitPromptAtMs = 0L
                    if (workspacePage == WorkspacePage.MCP) {
                        mcpTargetConnectionId = null
                    }
                    workspacePage = action.page
                }
                WorkspaceBackAction.CancelVoiceInput -> {
                    lastBackExitPromptAtMs = 0L
                    viewModel.cancelVoiceInput(silent = false)
                }
                WorkspaceBackAction.ExitClarificationReply -> {
                    lastBackExitPromptAtMs = 0L
                    viewModel.exitClarificationChatReply()
                }
                WorkspaceBackAction.OpenDrawer -> {
                    lastBackExitPromptAtMs = 0L
                    scope.launch { drawerState.open() }
                }
                WorkspaceBackAction.PromptExit -> {
                    lastBackExitPromptAtMs = nowMs
                    onShowSnackbar("再按一次返回桌面")
                }
                WorkspaceBackAction.ExitToBackground -> {
                    lastBackExitPromptAtMs = 0L
                    val activity = context.findActivity()
                    if (activity != null && !activity.moveTaskToBack(true)) {
                        activity.finish()
                    }
                }
            }
        }

        if (isWideLayout) {
            Row(modifier = Modifier.fillMaxSize()) {
                ConversationPermanentSidebar(
                    conversations = state.conversations,
                    cloud = cloudDrawer,
                    selectedConversationId = state.selectedConversationId,
                    disabled = state.sending,
                    scheduledTasksEnabled = state.scheduledTasksEnabled,
                    accountId = accountId,
                    profileNickname = state.profile?.nickname.orEmpty(),
                    profileAvatarUrl = state.profile?.avatarUrl.orEmpty(),
                    onNewConversation = onNewConversationAction,
                    onSelectConversation = onSelectConversationAction,
                    onRenameConversation = viewModel::renameConversation,
                    onSuggestTitle = viewModel::suggestTitle,
                    onTogglePin = viewModel::togglePin,
                    onToggleArchive = viewModel::toggleArchive,
                    onOpenScheduledTasks = { workspacePage = WorkspacePage.TASKS },
                    onOpenFileLibrary = { workspacePage = WorkspacePage.FILES },
                    onOpenSkillMarket = { workspacePage = WorkspacePage.SKILLS },
                    onOpenQqSessions = { workspacePage = WorkspacePage.QQ },
                    onOpenSettings = { workspacePage = WorkspacePage.SETTINGS },
                )
                VerticalDivider(color = colors.divider)
                Box(modifier = Modifier.weight(1f).fillMaxHeight()) {
                    WorkspaceMainPane(showDrawerButton = false, isWide = true)
                }
            }
        } else {
            ModalNavigationDrawer(
                drawerState = drawerState,
                gesturesEnabled = workspacePage == WorkspacePage.CHAT || drawerState.isOpen,
                drawerContent = {
                    ConversationDrawerContent(
                        conversations = state.conversations,
                        cloud = cloudDrawer,
                        selectedConversationId = state.selectedConversationId,
                        disabled = state.sending,
                        scheduledTasksEnabled = state.scheduledTasksEnabled,
                        accountId = accountId,
                        profileNickname = state.profile?.nickname.orEmpty(),
                        profileAvatarUrl = state.profile?.avatarUrl.orEmpty(),
                        onNewConversation = onNewConversationAction,
                        onSelectConversation = onSelectConversationAction,
                        onRenameConversation = viewModel::renameConversation,
                        onSuggestTitle = viewModel::suggestTitle,
                        onTogglePin = viewModel::togglePin,
                        onToggleArchive = viewModel::toggleArchive,
                        onOpenScheduledTasks = { workspacePage = WorkspacePage.TASKS },
                        onOpenFileLibrary = { workspacePage = WorkspacePage.FILES },
                        onOpenSkillMarket = { workspacePage = WorkspacePage.SKILLS },
                        onOpenQqSessions = { workspacePage = WorkspacePage.QQ },
                        onOpenSettings = { workspacePage = WorkspacePage.SETTINGS },
                        onCloseDrawer = { scope.launch { drawerState.close() } },
                    )
                },
            ) {
                WorkspaceMainPane(showDrawerButton = true, isWide = false)
            }
        }
    }

    projectPanel?.let { panel ->
        CloudProjectDialog(panel, cloudProjects, projectRevision, viewModel, ::openProjectSource) { projectPanel = null }
    }

    if (detailsSheetOpen && state.selectedConversationId.isNotBlank()) {
        val messages = state.detail?.messages.orEmpty()
        val messageRevision = remember(messages) {
            messages.flatMap { msg ->
                msg.attachments.orEmpty().map { it.id } +
                    msg.artifacts.orEmpty().map { it.id } +
                    msg.steps.orEmpty()
                        .filter { it.kind == "ocr" && (it.status == "completed" || it.errorCode == "OCR_OUTPUT_TRUNCATED") }
                        .map { it.id }
            }.joinToString(",")
        }
        ConversationDetailsSheet(
            conversationId = state.selectedConversationId,
            messages = messages,
            messageRevision = messageRevision,
            fileRevision = state.fileRevision,
            agentGlobalRevision = state.agentGlobalRevision,
            agentSessionRevisions = state.agentSessionRevisions,
            pendingAgentMcpCount = pendingAgentMcpCount,
            onOpenAgentMcpConfirmations = if (!state.instructionTurnId.isNullOrBlank()) {
                {
                    detailsSheetOpen = false
                    detailsTarget = null
                    detailsAgentTarget = null
                    agentMcpOpenNonce++
                }
            } else {
                null
            },
            initialTab = detailsSheetTab,
            initialTarget = detailsTarget?.takeIf { it.conversationId == state.selectedConversationId },
            initialAgentTarget = detailsAgentTarget,
            liveAgentPage = state.agentListPage,
            liveAgentLoading = state.agentListLoading,
            liveAgentError = state.agentListError,
            onRetryAgents = viewModel::refreshAgentSessions,
            onLoadAgentPage = { before -> viewModel.loadAgentSessionsPage(before) },
            onLoadAgentDetail = { sessionId, before, at -> viewModel.loadAgentThread(sessionId, before, at) },
            onOpenAgentArtifact = { artifact ->
                detailsSheetOpen = false
                detailsAgentTarget = null
                if (resolveFileReaderFormat(artifact.name, artifact.format) != null) {
                    readerTarget = FileReaderTarget(
                        conversationId = state.selectedConversationId,
                        fileId = artifact.id,
                        fileName = artifact.name,
                        format = artifact.format,
                    )
                } else {
                    handleDownloadFile(
                        state.selectedConversationId,
                        artifact.id,
                        artifact.name,
                    )
                }
            },
            onOpenExternalUrl = onOpenExternalUrl,
            documentRepository = viewModel.documentRepository,
            onLocateMessage = { msgId ->
                locateRequestId = msgId
                highlightedMessageId = msgId
            },
            onOpenInReader = { file ->
                readerTarget = FileReaderTarget(
                    conversationId = state.selectedConversationId,
                    fileId = file.id,
                    fileName = file.name,
                    size = file.size,
                    contentType = file.contentType,
                )
            },
            onDownloadFile = { file ->
                handleDownloadFile(state.selectedConversationId, file.id, file.name, file.contentType)
            },
            onToast = viewModel::notifyMessage,
            onDismiss = {
                detailsSheetOpen = false
                detailsTarget = null
                detailsAgentTarget = null
            },
        )
    }

    readerTarget?.let { target ->
        InAppFileReaderDialog(
            target = target,
            documentRepository = viewModel.documentRepository,
            mediaUploadRepository = viewModel.mediaUploadRepository,
            onDownload = { file ->
                handleDownloadFile(
                    conversationId = file.conversationId,
                    fileId = file.fileId,
                    fileName = file.fileName,
                    preferredMimeType = file.contentType,
                )
            },
            onDismiss = { readerTarget = null },
        )
    }

    snapshotTarget?.let { target ->
        WebSnapshotSheet(
            conversationId = target.conversationId,
            turnId = target.turnId,
            source = target.source,
            documentRepository = viewModel.documentRepository,
            onOpenExternalUrl = onOpenExternalUrl,
            onToast = viewModel::notifyMessage,
            onDismiss = { snapshotTarget = null },
        )
    }

    if (shareSheetOpen && state.detail != null) {
        ConversationShareSheet(
            conversation = state.detail!!.conversation,
            messages = state.detail!!.messages,
            sharingRepository = viewModel.sharingRepository,
            documentRepository = viewModel.documentRepository,
            onToast = viewModel::notifyMessage,
            onDismiss = { shareSheetOpen = false },
        )
    }

    if (createTaskInConversation && state.detail != null) {
        ScheduledTaskFormSheet(
            editingTask = null,
            conversationContext = InConversationTaskContext(
                conversationId = state.detail!!.conversation.id,
                title = state.detail!!.conversation.title,
                initialDescription = state.prompt,
            ),
            models = state.models,
            preferredModelId = state.selectedModelId,
            tasksRepository = viewModel.scheduledTasksRepository,
            onSaved = {
                createTaskInConversation = false
                viewModel.notifyMessage("定时任务已创建")
            },
            onDismiss = { createTaskInConversation = false },
        )
    }

    if (inspectingBillId != null || inspectingTurnBilling != null) {
        AnswerBillSheet(
            billId = inspectingBillId,
            turnScope = inspectingTurnBilling,
            currentConversationId = state.selectedConversationId,
            billingRepository = viewModel.billingRepository,
            billingUpdates = viewModel.billingUpdates,
            billingResyncs = viewModel.billingResyncs,
            onOpenConversation = { id ->
                workspacePage = WorkspacePage.CHAT
                viewModel.selectConversation(id)
            },
            onDismiss = {
                inspectingBillId = null
                inspectingTurnBilling = null
            },
        )
    }

    if (profileSheetOpen) {
        ProfileEditSheet(
            initialProfile = state.profile,
            profileRepository = viewModel.profileAndImRepository,
            onProfileUpdated = viewModel::updateProfile,
            onDismiss = { profileSheetOpen = false },
        )
    }

    if (preferencesSheetOpen) {
        PreferencesSheet(
            profileRepository = viewModel.profileAndImRepository,
            onDismiss = { preferencesSheetOpen = false },
        )
    }

    if (qqSettingsSheetOpen) {
        QqSettingsSheet(
            models = state.models,
            profileRepository = viewModel.profileAndImRepository,
            onDismiss = { qqSettingsSheetOpen = false },
        )
    }

    if (walletSheetOpen) {
        WalletSheet(
            redemptionEnabled = state.billingCapabilities.redemption,
            currentConversationId = state.selectedConversationId,
            billingRepository = viewModel.billingRepository,
            billingUpdates = viewModel.billingUpdates,
            onOpenConversation = { id ->
                workspacePage = WorkspacePage.CHAT
                viewModel.selectConversation(id)
            },
            onDismiss = { walletSheetOpen = false },
        )
    }
}

private val INSTRUCTION_TIME_FORMATTER: DateTimeFormatter =
    DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault())

private fun formatInstructionTime(iso: String): String? {
    if (iso.isBlank()) return null
    val instant = runCatching { Instant.parse(iso) }
        .recoverCatching { OffsetDateTime.parse(iso).toInstant() }
        .getOrNull() ?: return null
    return INSTRUCTION_TIME_FORMATTER.format(instant)
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

private fun openDownloadedFile(context: Context, file: DownloadedFileResult): Boolean {
    val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(file.uri, file.mimeType)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    return runCatching { context.startActivity(intent) }.isSuccess
}

@Composable
private fun WorkspaceTopBar(
    title: String,
    archived: Boolean,
    showDrawerButton: Boolean,
    showDetailsButton: Boolean,
    showShareButton: Boolean,
    showScheduleButton: Boolean,
    activeAgentCount: Int = 0,
    connectionState: SyncConnectionState,
    hasUnreadAnnouncements: Boolean,
    onOpenDrawer: () -> Unit,
    onClickConnection: () -> Unit,
    onOpenAgents: () -> Unit = {},
    onOpenShare: () -> Unit,
    onCreateSchedule: () -> Unit,
    onOpenDetails: () -> Unit,
    onOpenAnnouncements: () -> Unit,
) {
    val colors = PaTheme.colors
    val iconButtonSize = if (showDrawerButton) 34.dp else 38.dp
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = if (showDrawerButton) 6.dp else 14.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        if (showDrawerButton) {
            IconButton(onClick = onOpenDrawer, modifier = Modifier.size(40.dp)) {
                Icon(
                    imageVector = Icons.Outlined.Menu,
                    contentDescription = "打开会话列表",
                    tint = colors.ink,
                    modifier = Modifier.size(21.dp),
                )
            }
        }

        Row(
            modifier = Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (archived) {
                Box(
                    modifier = Modifier
                        .clip(PaShapeTokens.pill)
                        .background(colors.rail)
                        .border(1.dp, colors.divider, PaShapeTokens.pill)
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = "已归档",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.secondary,
                    )
                }
            }
        }

        if (activeAgentCount > 0) {
            Row(
                modifier = Modifier
                    .clip(PaShapeTokens.pill)
                    .background(colors.accentSoft)
                    .border(1.dp, colors.controlBorder, PaShapeTokens.pill)
                    .clickable(onClick = onOpenAgents)
                    .semantics { contentDescription = "查看 $activeAgentCount 个运行中的子 Agent" }
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.SmartToy,
                    contentDescription = null,
                    tint = colors.ink,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = activeAgentCount.toString(),
                    style = MaterialTheme.typography.labelMedium.copy(
                        fontWeight = FontWeight.SemiBold,
                        fontFeatureSettings = "tnum",
                    ),
                    color = colors.ink,
                )
            }
        }

        if (showDrawerButton && connectionState == SyncConnectionState.CONNECTED) {
            Box(
                modifier = Modifier
                    .size(24.dp)
                    .clip(CircleShape)
                    .clickable(onClick = onClickConnection)
                    .semantics { contentDescription = connectionState.label },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(colors.success),
                )
            }
        } else {
            ConnectionDot(
                label = connectionState.label,
                connected = connectionState == SyncConnectionState.CONNECTED,
                modifier = Modifier
                    .clip(PaShapeTokens.xs)
                    .clickable(onClick = onClickConnection)
                    .padding(horizontal = 4.dp, vertical = 4.dp),
            )
        }

        if (showScheduleButton) {
            IconButton(onClick = onCreateSchedule, modifier = Modifier.size(iconButtonSize)) {
                Icon(
                    imageVector = Icons.Outlined.Schedule,
                    contentDescription = "在此对话创建定时任务",
                    tint = colors.ink,
                    modifier = Modifier.size(19.dp),
                )
            }
        }

        if (showShareButton) {
            IconButton(onClick = onOpenShare, modifier = Modifier.size(iconButtonSize)) {
                Icon(
                    imageVector = Icons.Outlined.Share,
                    contentDescription = "分享会话",
                    tint = colors.ink,
                    modifier = Modifier.size(19.dp),
                )
            }
        }

        if (showDetailsButton) {
            IconButton(onClick = onOpenDetails, modifier = Modifier.size(iconButtonSize)) {
                Icon(
                    imageVector = Icons.Outlined.FolderOpen,
                    contentDescription = "对话详情与文件",
                    tint = colors.ink,
                    modifier = Modifier.size(19.dp),
                )
            }
        }

        Box {
            IconButton(onClick = onOpenAnnouncements, modifier = Modifier.size(iconButtonSize)) {
                Icon(
                    imageVector = Icons.Outlined.Campaign,
                    contentDescription = "站内公告",
                    tint = colors.ink,
                    modifier = Modifier.size(19.dp),
                )
            }
            if (hasUnreadAnnouncements) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = 8.dp, end = 8.dp)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(colors.danger),
                )
            }
        }
    }
}

@Composable
private fun WelcomeView(
    onSelectStarter: (String) -> Unit,
) {
    val colors = PaTheme.colors
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        BrandMark(size = 44.dp)
        Spacer(modifier = Modifier.height(14.dp))
        Text(
            text = "今天想聊些什么？",
            style = MaterialTheme.typography.headlineSmall,
            color = colors.ink,
        )
        Spacer(modifier = Modifier.height(22.dp))
        Column(
            modifier = Modifier.widthIn(max = 520.dp).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            STARTER_PROMPTS.forEach { starter ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.panel)
                        .background(colors.rail)
                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                        .clickable { onSelectStarter(starter.text) }
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(32.dp)
                            .clip(PaShapeTokens.control)
                            .background(colors.surface)
                            .border(1.dp, colors.divider, PaShapeTokens.control),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = starter.icon,
                            contentDescription = null,
                            tint = colors.ink,
                            modifier = Modifier.size(17.dp),
                        )
                    }
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = starter.title,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                        )
                        Text(
                            text = starter.description,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.secondary,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MessageStreamList(
    conversationId: String,
    messages: List<Message>,
    unreadResultMessageId: String?,
    locateRequestId: String?,
    highlightedMessageId: String?,
    onLocateConsumed: () -> Unit,
    onSaveProjectMemory: ((Message) -> Unit)? = null,
    onOpenProjectSource: (ProjectSource) -> Unit = {},
    drawerOpen: Boolean,
    canRetry: Boolean,
    exportFormats: List<String>,
    followUpMessageId: String?,
    canSendFollowUp: Boolean,
    savingSkillTurnIds: Set<String>,
    savedSkillTurnIds: Set<String>,
    onMarkResultRead: (String, String) -> Unit,
    onRetryTurn: (String) -> Unit,
    onExportReply: (String, String) -> Unit,
    onSelectFollowUp: (String, String) -> Unit,
    onSaveSkillDraft: (String) -> Unit,
    onConfirmTransform: suspend (String) -> String?,
    mailboxRepository: MailboxRepository,
    onEmailDraftUpdated: (EmailActionDraft) -> Unit,
    onOpenMcpSettings: (String?) -> Unit,
    onRetryMcp: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenWebSnapshot: (Message, WebSource) -> Unit,
    onOpenDocumentLink: (String) -> Unit,
    onOpenAttachment: (Attachment) -> Unit,
    onOpenArtifact: (Artifact) -> Unit,
    onDownloadArtifact: (Artifact) -> Unit,
    onOpenEmailAttachment: (String, EmailAttachmentFile) -> Unit,
    onDownloadEmailAttachment: (String, EmailAttachmentFile) -> Unit,
    onOpenBill: (String) -> Unit,
    onOpenTurnBill: (String) -> Unit,
    onOpenAgentThread: (String) -> Unit,
    onToast: (String) -> Unit,
) {
    val colors = PaTheme.colors
    val density = LocalDensity.current
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val isDragged by listState.interactionSource.collectIsDraggedAsState()
    val followController = remember(conversationId) { MessageStreamFollowController(initialAutoFollow = true) }
    var autoFollow by remember(conversationId) { mutableStateOf(true) }
    val reattachThresholdPx = remember(density) { with(density) { 12.dp.roundToPx() } }
    val jumpButtonThresholdPx = remember(density) { with(density) { 28.dp.roundToPx() } }
    val latestMessages by rememberUpdatedState(messages)
    val latestLocateRequestId by rememberUpdatedState(locateRequestId)

    val bottomMetrics by remember {
        derivedStateOf { readBottomViewportMetrics(listState) }
    }
    val isAtBottom by remember(jumpButtonThresholdPx) {
        derivedStateOf { bottomMetrics.isAtBottom(jumpButtonThresholdPx) }
    }

    val nestedScrollConnection = remember(followController) {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source == NestedScrollSource.UserInput && available.y != 0f) {
                    autoFollow = followController.onUserPreScroll(available.y)
                }
                return Offset.Zero
            }
        }
    }

    val latestUserMessageId = remember(messages) {
        messages.lastOrNull { it.role == "user" }?.id
    }
    var seenUserMessageId by remember(conversationId) { mutableStateOf<String?>(null) }
    LaunchedEffect(conversationId, latestUserMessageId) {
        val previous = seenUserMessageId
        seenUserMessageId = latestUserMessageId
        if (previous != null && latestUserMessageId != null && latestUserMessageId != previous) {
            autoFollow = followController.onNewTurnSubmitted()
        }
    }

    LaunchedEffect(conversationId) {
        snapshotFlow {
            Triple(autoFollow, isDragged || listState.isScrollInProgress, readBottomViewportMetrics(listState))
        }.collect { (_, busyScrolling, metrics) ->
            val updated = followController.onViewportChanged(metrics, reattachThresholdPx)
            if (updated != autoFollow) {
                autoFollow = updated
            }
            val currentMessages = latestMessages
            if (updated && !busyScrolling && latestLocateRequestId == null && currentMessages.isNotEmpty() && metrics.canScrollForward) {
                listState.scrollToItem(currentMessages.size)
            }
        }
    }

    LaunchedEffect(locateRequestId, messages.size) {
        val targetId = locateRequestId ?: return@LaunchedEffect
        val idx = messages.indexOfFirst { it.id == targetId }
        if (idx >= 0) {
            autoFollow = followController.onLocateMessageRequested()
            listState.animateScrollToItem(idx)
            onLocateConsumed()
        }
    }

    val streamTailSignature = remember(messages) { computeStreamTailSignature(messages) }
    LaunchedEffect(conversationId, streamTailSignature, autoFollow, isDragged, locateRequestId) {
        if (autoFollow && !isDragged && messages.isNotEmpty() && locateRequestId == null) {
            withFrameNanos { }
            if (autoFollow && !isDragged && !listState.isScrollInProgress && latestLocateRequestId == null && latestMessages.isNotEmpty()) {
                listState.scrollToItem(latestMessages.size)
            }
        }
    }

    val renderedUnreadId = remember(messages, unreadResultMessageId) {
        messages.firstOrNull {
            it.id == unreadResultMessageId && (it.status == "completed" || it.status == "failed")
        }?.id
    }

    val unreadVisible by remember(renderedUnreadId) {
        derivedStateOf {
            if (renderedUnreadId == null) {
                false
            } else {
                listState.layoutInfo.visibleItemsInfo.any { it.key == renderedUnreadId }
            }
        }
    }

    LaunchedEffect(conversationId, renderedUnreadId, unreadVisible, drawerOpen) {
        if (renderedUnreadId != null && unreadVisible && !drawerOpen) {
            onMarkResultRead(conversationId, renderedUnreadId)
        }
    }

    Box(modifier = Modifier.fillMaxSize()) {
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxSize()
                .nestedScroll(nestedScrollConnection),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            items(messages, key = { it.id }) { message ->
                val isHighlighted = highlightedMessageId == message.id
                val highlightModifier = if (isHighlighted) {
                    Modifier
                        .clip(PaShapeTokens.panel)
                        .background(colors.accentSoft)
                        .border(1.dp, colors.controlBorderStrong, PaShapeTokens.panel)
                        .padding(8.dp)
                } else {
                    Modifier
                }

                Column(modifier = Modifier.fillMaxWidth().then(highlightModifier)) {
                    if (message.role == "user") {
                        UserMessageBubble(
                            message = message,
                            onOpenAttachment = onOpenAttachment,
                        )
                    } else {
                        val hasClarificationReply = messages.any {
                            it.turnId == message.turnId && !it.clarificationReplyTo.isNullOrBlank()
                        }
                        AssistantMessageBlock(
                            conversationId = message.sourceConversationId ?: conversationId,
                            message = message,
                            canRetry = canRetry,
                            hasClarificationReply = hasClarificationReply,
                            exportFormats = exportFormats,
                            followUpQuestions = if (message.id == followUpMessageId) message.followUpQuestions.orEmpty() else emptyList(),
                            canSendFollowUp = canSendFollowUp,
                            savingSkill = message.turnId in savingSkillTurnIds,
                            savedSkill = message.skill?.draftSaved == true || message.turnId in savedSkillTurnIds,
                            mailboxRepository = mailboxRepository,
                            onEmailDraftUpdated = onEmailDraftUpdated,
                            onRetryTurn = { onRetryTurn(message.turnId) },
                            onExportReply = { format -> onExportReply(message.id, format) },
                            onSelectFollowUp = { q -> onSelectFollowUp(message.id, q) },
                            onSaveSkillDraft = { onSaveSkillDraft(message.turnId) },
                            onConfirmTransform = onConfirmTransform,
                            onOpenMcpSettings = onOpenMcpSettings,
                            onRetryMcp = { onRetryMcp(message.turnId) },
                            onOpenExternalUrl = onOpenExternalUrl,
                            onOpenWebSnapshot = { src -> onOpenWebSnapshot(message, src) },
                            onOpenDocumentLink = onOpenDocumentLink,
                            onOpenArtifact = onOpenArtifact,
                            onDownloadArtifact = onDownloadArtifact,
                            onOpenEmailAttachment = { file ->
                                onOpenEmailAttachment(message.sourceConversationId ?: conversationId, file)
                            },
                            onDownloadEmailAttachment = { file ->
                                onDownloadEmailAttachment(message.sourceConversationId ?: conversationId, file)
                            },
                            onOpenBill = onOpenBill,
                            onOpenTurnBill = { onOpenTurnBill(message.turnId) },
                            onOpenAgentThread = onOpenAgentThread,
                            onToast = onToast,
                        )
                    }
                    if (onSaveProjectMemory != null && message.content.isNotBlank() && message.scheduledRunId == null &&
                        (message.role == "user" || message.status == "completed")) {
                        PaSecondaryButton("保存为项目记忆", onClick = { onSaveProjectMemory(message) })
                    }
                    if (!message.projectSources.isNullOrEmpty()) {
                        var sourcesExpanded by remember(message.id) { mutableStateOf(false) }
                        PaSecondaryButton(if (sourcesExpanded) "收起项目参考" else "本轮项目参考",
                            onClick = { sourcesExpanded = !sourcesExpanded })
                        if (sourcesExpanded) message.projectSources.orEmpty().forEachIndexed { index, source ->
                            PaSecondaryButton(
                                text = (if (source.memoryId != null) "已保存记忆 " else "历史消息 ") + (index + 1),
                                onClick = { onOpenProjectSource(source) },
                            )
                        }
                    }
                }
            }
            if (messages.isNotEmpty()) {
                item(key = MESSAGE_STREAM_BOTTOM_ANCHOR_KEY) {
                    Spacer(modifier = Modifier.height(1.dp))
                }
            }
        }

        AnimatedVisibility(
            visible = !isAtBottom && messages.isNotEmpty(),
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = 12.dp),
        ) {
            SmallFloatingActionButton(
                onClick = {
                    autoFollow = followController.onJumpToBottomClicked()
                    scope.launch {
                        if (messages.isNotEmpty()) {
                            listState.animateScrollToItem(messages.size)
                        }
                    }
                },
                shape = CircleShape,
                containerColor = colors.surface,
                contentColor = colors.ink,
                modifier = Modifier.border(1.dp, colors.controlBorder, CircleShape),
            ) {
                Icon(
                    imageVector = Icons.Outlined.ArrowDownward,
                    contentDescription = "回到底部",
                    modifier = Modifier.size(18.dp),
                )
            }
        }
    }
}

private fun readBottomViewportMetrics(listState: LazyListState): BottomViewportMetrics {
    val info = listState.layoutInfo
    val lastVisible = info.visibleItemsInfo.lastOrNull()
    return BottomViewportMetrics(
        totalItemsCount = info.totalItemsCount,
        lastVisibleItemIndex = lastVisible?.index,
        lastVisibleItemBottomPx = if (lastVisible != null) lastVisible.offset + lastVisible.size else 0,
        viewportBottomPx = info.viewportEndOffset - info.afterContentPadding,
        canScrollForward = listState.canScrollForward,
    )
}

@Composable
private fun UserMessageBubble(
    message: Message,
    onOpenAttachment: (Attachment) -> Unit,
) {
    val colors = PaTheme.colors
    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val attachments = message.attachments.orEmpty()
        if (attachments.isNotEmpty()) {
            Column(
                horizontalAlignment = Alignment.End,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                attachments.forEach { file ->
                    Row(
                        modifier = Modifier
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .clickable { onOpenAttachment(file) }
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FileTypeBadge(presentation = filePresentation(file.name))
                        Text(
                            text = file.name,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 220.dp),
                        )
                    }
                }
            }
        }

        if (message.content.isNotBlank()) {
            SelectionContainer {
                Box(
                    modifier = Modifier
                        .widthIn(max = 310.dp)
                        .clip(RoundedCornerShape(18.dp))
                        .background(colors.rail)
                        .border(1.dp, colors.divider, RoundedCornerShape(18.dp))
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                ) {
                    Text(
                        text = message.content,
                        style = MaterialTheme.typography.bodyLarge,
                        color = colors.ink,
                    )
                }
            }
        }
    }
}

@Composable
private fun AssistantMessageBlock(
    conversationId: String,
    message: Message,
    canRetry: Boolean,
    hasClarificationReply: Boolean,
    exportFormats: List<String>,
    followUpQuestions: List<String>,
    canSendFollowUp: Boolean,
    savingSkill: Boolean,
    savedSkill: Boolean,
    mailboxRepository: MailboxRepository,
    onEmailDraftUpdated: (EmailActionDraft) -> Unit,
    onRetryTurn: () -> Unit,
    onExportReply: (String) -> Unit,
    onSelectFollowUp: (String) -> Unit,
    onSaveSkillDraft: () -> Unit,
    onConfirmTransform: suspend (String) -> String?,
    onOpenMcpSettings: (String?) -> Unit,
    onRetryMcp: () -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenDocumentLink: (String) -> Unit,
    onOpenArtifact: (Artifact) -> Unit,
    onDownloadArtifact: (Artifact) -> Unit,
    onOpenEmailAttachment: (EmailAttachmentFile) -> Unit,
    onDownloadEmailAttachment: (EmailAttachmentFile) -> Unit,
    onOpenBill: (String) -> Unit,
    onOpenTurnBill: () -> Unit,
    onOpenAgentThread: (String) -> Unit,
    onToast: (String) -> Unit,
) {
    val colors = PaTheme.colors
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    var copied by remember(message.id) { mutableStateOf(false) }
    var exportMenuOpen by remember(message.id) { mutableStateOf(false) }

    val status = message.status
    val hasPendingMcpConfirmation = message.steps.orEmpty().any { it.activity?.mcp?.confirmation == "pending" }
    val canExport = status == "completed" &&
        message.content.isNotBlank() &&
        message.clarification == null &&
        !hasPendingMcpConfirmation &&
        message.scheduledRunId.isNullOrBlank()
    val showRetryExport = canExport &&
        message.export?.status == "failed" &&
        message.export!!.format in exportFormats
    val nonXlsxFormats = exportFormats.filter { it != "xlsx" }
    val showExportMenu = canExport &&
        !showRetryExport &&
        message.content != "文件已生成。" &&
        message.skill?.draft == null &&
        message.skill?.transformDraft == null &&
        message.skill?.emailDraft == null &&
        message.skill?.status != "needs_input" &&
        nonXlsxFormats.isNotEmpty()
    val showRetryTurn = status == "failed" &&
        message.scheduledRunId.isNullOrBlank() &&
        !hasClarificationReply
    val showCopy = status == "completed" && message.content.isNotBlank()
    val turnBilling = message.agentTurnBilling && message.sourceConversationId.isNullOrBlank()
    val showBill = turnBilling || !message.billingId.isNullOrBlank()
    val hasActions = showCopy || showRetryExport || showExportMenu || showBill || showRetryTurn

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            BrandMark(size = 22.dp)
            Text(
                text = if (!message.scheduledRunId.isNullOrBlank()) "定时任务报告" else "助手",
                style = MaterialTheme.typography.labelLarge,
                color = colors.ink,
            )
        }

        TurnProcessCard(
            message = message,
            onOpenWebSnapshot = onOpenWebSnapshot,
            onOpenExternalUrl = onOpenExternalUrl,
            onOpenMcpSettings = onOpenMcpSettings,
            onRetryMcp = if (canRetry) onRetryMcp else null,
            onOpenAgentThread = onOpenAgentThread,
        )

        val agentInstructions = message.agentInstructions.orEmpty()
        if (agentInstructions.isNotEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.panel)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.panel)
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "本轮补充指令 (${agentInstructions.size})",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.secondary,
                )
                agentInstructions.forEachIndexed { idx, instruction ->
                    if (idx > 0) {
                        HorizontalDivider(color = colors.divider)
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Text(
                            text = "${idx + 1}.",
                            style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                            color = colors.secondary,
                        )
                        SelectionContainer(modifier = Modifier.weight(1f)) {
                            Text(
                                text = instruction.content,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.ink,
                            )
                        }
                        formatInstructionTime(instruction.at)?.let { ts ->
                            Text(
                                text = ts,
                                style = MaterialTheme.typography.labelSmall.copy(fontFeatureSettings = "tnum"),
                                color = colors.secondary,
                            )
                        }
                    }
                }
            }
        }

        if (message.answerReplaced && status == "generating") {
            Text(
                text = "正在重新生成回答，已替换上一版草稿。",
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
            )
        }

        if (message.content.isNotBlank()) {
            MarkdownContent(
                content = message.content,
                highlightCode = status != "queued" && status != "generating",
                webSources = message.web?.sources.orEmpty(),
                citationUrls = message.skill?.citationUrls,
                onOpenExternalUrl = onOpenExternalUrl,
                onOpenWebSnapshot = onOpenWebSnapshot,
                onOpenDocumentLink = onOpenDocumentLink,
                onCodeCopied = onToast,
            )
        }

        message.skill?.draft?.let { draft ->
            SkillDraftCard(
                draft = draft,
                saving = savingSkill,
                saved = savedSkill,
                onSave = onSaveSkillDraft,
            )
        }

        message.skill?.transformDraft?.let { draft ->
            TransformDraftCard(
                draft = draft,
                canConfirm = canRetry,
                onConfirm = onConfirmTransform,
            )
        }

        message.skill?.emailDraft?.let { draft ->
            EmailActionDraftCard(
                conversationId = conversationId,
                draft = draft,
                mailboxRepository = mailboxRepository,
                onUpdated = onEmailDraftUpdated,
                onToast = onToast,
            )
        }

        val emailAttachments = remember(message.emailAttachments, message.skill?.savedAttachments) {
            message.emailAttachments?.takeIf { it.isNotEmpty() } ?: message.skill?.savedAttachments.orEmpty()
        }
        if (emailAttachments.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                emailAttachments.forEach { file ->
                    val presentation = filePresentation(file.name)
                    val emailSubject = file.sourceMeta?.emailSubject?.trim().orEmpty()
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .clickable { onOpenEmailAttachment(file) }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        FileTypeBadge(presentation = presentation)
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = file.name,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                Box(
                                    modifier = Modifier
                                        .clip(PaShapeTokens.pill)
                                        .background(colors.accent.copy(alpha = 0.12f))
                                        .padding(horizontal = 6.dp, vertical = 2.dp),
                                ) {
                                    Text(
                                        text = "邮件附件",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.accent,
                                    )
                                }
                            }
                            val subtitle = buildString {
                                append(fileSizeLabel(file.size))
                                if (emailSubject.isNotEmpty()) {
                                    append(" · ")
                                    append(emailSubject)
                                }
                            }
                            Text(
                                text = subtitle,
                                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                color = colors.secondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        IconButton(
                            onClick = { onDownloadEmailAttachment(file) },
                            modifier = Modifier.size(34.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Download,
                                contentDescription = "下载 ${file.name}",
                                tint = colors.secondary,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }
        }

        val artifacts = message.artifacts.orEmpty()
        if (artifacts.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                artifacts.forEach { file ->
                    val presentation = filePresentation(file.name, file.format)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .clickable { onOpenArtifact(file) }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        FileTypeBadge(presentation = presentation)
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = file.name,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Medium,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = "${presentation.label} · ${fileSizeLabel(file.size)}",
                                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                color = colors.secondary,
                            )
                        }
                        IconButton(
                            onClick = { onDownloadArtifact(file) },
                            modifier = Modifier.size(34.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Download,
                                contentDescription = "下载 ${file.name}",
                                tint = colors.secondary,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }
        }

        if (status == "completed" && message.export?.status == "failed" && !message.export?.error?.message.isNullOrBlank()) {
            Text(
                text = message.export!!.error!!.message,
                style = MaterialTheme.typography.bodySmall,
                color = colors.danger,
            )
        }

        message.error?.message?.takeIf { it.isNotBlank() }?.let { errMsg ->
            Text(
                text = errMsg,
                style = MaterialTheme.typography.bodySmall,
                color = colors.danger,
            )
        }

        if (hasActions) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (showCopy) {
                    ActionPill(
                        icon = if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
                        label = if (copied) "已复制" else "复制",
                        onClick = {
                            clipboard.setText(AnnotatedString(message.content))
                            copied = true
                            onToast("回复已复制到剪贴板")
                            scope.launch {
                                delay(1_800L)
                                copied = false
                            }
                        },
                    )
                }

                if (showRetryExport) {
                    ActionPill(
                        icon = Icons.Outlined.Refresh,
                        label = "重试导出",
                        enabled = canRetry,
                        onClick = { onExportReply(message.export!!.format) },
                    )
                }

                if (showExportMenu) {
                    Box {
                        ActionPill(
                            icon = Icons.Outlined.Download,
                            label = "导出",
                            enabled = canRetry,
                            onClick = { exportMenuOpen = true },
                        )
                        DropdownMenu(
                            expanded = exportMenuOpen,
                            onDismissRequest = { exportMenuOpen = false },
                            containerColor = colors.surface,
                        ) {
                            nonXlsxFormats.forEach { format ->
                                DropdownMenuItem(
                                    text = { Text(ExportFormatLabels[format] ?: format, color = colors.ink) },
                                    onClick = {
                                        exportMenuOpen = false
                                        onExportReply(format)
                                    },
                                )
                            }
                        }
                    }
                }

                if (showBill) {
                    ActionPill(
                        icon = Icons.AutoMirrored.Outlined.ReceiptLong,
                        label = "账单",
                        onClick = {
                            if (turnBilling) {
                                onOpenTurnBill()
                            } else {
                                message.billingId?.takeIf { it.isNotBlank() }?.let(onOpenBill)
                            }
                        },
                    )
                }

                if (showRetryTurn) {
                    ActionPill(
                        icon = Icons.Outlined.Refresh,
                        label = "重试本轮",
                        enabled = canRetry,
                        onClick = onRetryTurn,
                    )
                }
            }
        }

        if (followUpQuestions.isNotEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "推荐追问",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.secondary,
                )
                followUpQuestions.forEach { question ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.surface)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .clickable(enabled = canSendFollowUp) { onSelectFollowUp(question) }
                            .padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = question,
                            style = MaterialTheme.typography.bodyMedium,
                            color = if (canSendFollowUp) colors.ink else colors.secondary.copy(alpha = 0.45f),
                            modifier = Modifier.weight(1f),
                        )
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.ArrowForward,
                            contentDescription = null,
                            tint = if (canSendFollowUp) colors.secondary else colors.secondary.copy(alpha = 0.45f),
                            modifier = Modifier.size(15.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ActionPill(
    icon: ImageVector,
    label: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Row(
        modifier = Modifier
            .clip(PaShapeTokens.control)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.control)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (enabled) colors.secondary else colors.secondary.copy(alpha = 0.45f),
            modifier = Modifier.size(14.dp),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = if (enabled) colors.secondary else colors.secondary.copy(alpha = 0.45f),
        )
    }
}

@Composable
private fun SkillDraftCard(
    draft: SkillDraft,
    saving: Boolean,
    saved: Boolean,
    onSave: () -> Unit,
) {
    val colors = PaTheme.colors
    var expanded by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.controlBorder, PaShapeTokens.panel)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = Icons.Outlined.AutoAwesome,
                contentDescription = null,
                tint = colors.ink,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = draft.name,
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
            )
        }
        if (draft.description.isNotBlank()) {
            Text(text = draft.description, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
        }
        if (draft.inputHint.isNotBlank()) {
            Text(text = draft.inputHint, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
        }
        if (draft.instructions.isNotBlank()) {
            Row(
                modifier = Modifier
                    .clip(PaShapeTokens.xs)
                    .clickable { expanded = !expanded }
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = "查看执行说明",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.secondary,
                )
                Icon(
                    imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                    tint = colors.secondary,
                    modifier = Modifier.size(15.dp),
                )
            }
            if (expanded) {
                Text(
                    text = draft.instructions,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
        }
        if (saved) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Check,
                    contentDescription = null,
                    tint = colors.success,
                    modifier = Modifier.size(15.dp),
                )
                Text(
                    text = "已保存",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.success,
                )
            }
        } else {
            PaPrimaryButton(
                text = if (saving) "正在保存…" else "保存技能",
                onClick = onSave,
                loading = saving,
            )
        }
    }
}
