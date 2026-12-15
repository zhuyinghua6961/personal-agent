package com.personalagent.feature.chat

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.Campaign
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material.icons.automirrored.outlined.ReceiptLong
import androidx.compose.material.icons.outlined.Refresh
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
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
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
import com.personalagent.core.model.Artifact
import com.personalagent.core.model.ExportFormatLabels
import com.personalagent.core.model.Message
import com.personalagent.core.model.SKILL_COMMAND_PREFIX
import com.personalagent.core.model.SkillDraft
import com.personalagent.core.model.ThemePreference
import com.personalagent.core.model.TransformDraft
import com.personalagent.core.model.WebSource
import com.personalagent.core.network.SyncConnectionState
import com.personalagent.core.ui.FileTypeBadge
import com.personalagent.core.ui.MarkdownContent
import com.personalagent.core.ui.filePresentation
import com.personalagent.core.ui.fileSizeLabel
import com.personalagent.feature.composer.ComposerBar
import com.personalagent.feature.conversations.ConversationDrawerContent
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private data class StarterPrompt(
    val icon: ImageVector,
    val title: String,
    val description: String,
    val text: String,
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
    signingOut: Boolean,
    onSelectTheme: (ThemePreference) -> Unit,
    onChangePassword: () -> Unit,
    onSignOut: () -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onShowSnackbar: (String) -> Unit,
    viewModel: ChatViewModel = hiltViewModel(),
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val drawerState = rememberDrawerState(initialValue = DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val colors = PaTheme.colors

    LaunchedEffect(Unit) {
        viewModel.snackbarEvents.collect { msg ->
            onShowSnackbar(msg)
        }
    }

    ModalNavigationDrawer(
        drawerState = drawerState,
        drawerContent = {
            ConversationDrawerContent(
                conversations = state.conversations,
                selectedConversationId = state.selectedConversationId,
                disabled = state.sending,
                scheduledTasksEnabled = state.scheduledTasksEnabled,
                accountId = accountId,
                selfServiceEnabled = selfServiceEnabled,
                themePreference = themePreference,
                signingOut = signingOut,
                onSelectTheme = onSelectTheme,
                onNewConversation = viewModel::startNewConversation,
                onSelectConversation = viewModel::selectConversation,
                onRenameConversation = viewModel::renameConversation,
                onSuggestTitle = viewModel::suggestTitle,
                onTogglePin = viewModel::togglePin,
                onToggleArchive = viewModel::toggleArchive,
                onOpenScheduledTasks = { viewModel.notifyComingSoon("定时任务管理") },
                onOpenSkillMarket = { viewModel.notifyComingSoon("技能市场") },
                onOpenQqSessions = { viewModel.notifyComingSoon("QQ 会话") },
                onChangePassword = onChangePassword,
                onSignOut = onSignOut,
                onCloseDrawer = { scope.launch { drawerState.close() } },
            )
        },
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.canvas)
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            WorkspaceTopBar(
                title = state.detail?.conversation?.title
                    ?: if (state.selectedConversationId.isNotBlank()) "云端对话" else "新对话",
                archived = state.detail?.conversation?.archived == true,
                connectionState = state.connectionState,
                hasUnreadAnnouncements = state.hasUnreadAnnouncements,
                onOpenDrawer = { scope.launch { drawerState.open() } },
                onClickConnection = {
                    if (state.connectionState != SyncConnectionState.CONNECTED) {
                        viewModel.requestResync()
                    }
                },
                onOpenAnnouncements = { viewModel.notifyComingSoon("站内公告") },
            )

            HorizontalDivider(color = colors.divider)

            val bannerError = state.workspaceFailure ?: state.syncError
            if (!bannerError.isNullOrBlank()) {
                PaBanner(
                    text = bannerError,
                    tone = BannerTone.Error,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }

            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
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
                            drawerOpen = drawerState.isOpen,
                            canRetry = state.canRetry,
                            exportFormats = state.activeExportFormats,
                            savingSkillTurnIds = state.savingSkillTurnIds,
                            savedSkillTurnIds = state.savedSkillTurnIds,
                            onMarkResultRead = viewModel::markResultRead,
                            onRetryTurn = viewModel::retryTurn,
                            onExportReply = viewModel::exportReply,
                            onSaveSkillDraft = viewModel::saveSkillDraft,
                            onConfirmTransform = viewModel::confirmTransform,
                            onOpenExternalUrl = onOpenExternalUrl,
                            onOpenWebSnapshot = { src ->
                                viewModel.notifyComingSoon("网页快照预览（${src.title.ifBlank { "网页" }}）")
                            },
                            onOpenDocumentLink = {
                                viewModel.notifyComingSoon("文档定位预览")
                            },
                            onOpenArtifact = { artifact ->
                                viewModel.notifyComingSoon("文件下载（${artifact.name}）")
                            },
                            onOpenBill = {
                                viewModel.notifyComingSoon("账单明细")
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
                    autoOpen = activeClarification == state.latestAssistant && !drawerState.isOpen,
                    available = state.canRetry,
                    typingInChat = state.replyToClarificationTurnId == activeClarification.turnId,
                    onEnterChatReply = { viewModel.enterClarificationChatReply(activeClarification.turnId) },
                    onExitChatReply = viewModel::exitClarificationChatReply,
                    onSubmitAnswers = { answers ->
                        viewModel.submitClarificationAnswers(activeClarification.turnId, answers)
                    },
                )
            }

            if (state.detail?.scheduledExecution != true) {
                ComposerBar(
                    prompt = state.prompt,
                    onPromptChange = viewModel::updatePrompt,
                    models = state.models,
                    selectedModelId = state.selectedModelId,
                    currentModel = state.currentModel,
                    thinkingMode = state.thinkingMode,
                    thinkingEffort = state.thinkingEffort,
                    skills = state.skills,
                    sending = state.sending,
                    canSend = state.canSend,
                    stopping = state.activeTurn != null && state.stoppingTurnId == state.activeTurn?.turnId,
                    replyingToClarification = activeClarification != null &&
                        state.replyToClarificationTurnId == activeClarification.turnId,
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
                    onPickAttachment = { viewModel.notifyComingSoon("文件附件与语音输入") },
                    contextUsageButton = {
                        ContextUsageRingButton(
                            model = state.currentModel,
                            messages = state.detail?.messages.orEmpty(),
                            prompt = state.prompt,
                            hasAttachments = false,
                        )
                    },
                )
            }
        }
    }
}

@Composable
private fun WorkspaceTopBar(
    title: String,
    archived: Boolean,
    connectionState: SyncConnectionState,
    hasUnreadAnnouncements: Boolean,
    onOpenDrawer: () -> Unit,
    onClickConnection: () -> Unit,
    onOpenAnnouncements: () -> Unit,
) {
    val colors = PaTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        IconButton(onClick = onOpenDrawer) {
            Icon(
                imageVector = Icons.Outlined.Menu,
                contentDescription = "打开会话列表",
                tint = colors.ink,
                modifier = Modifier.size(21.dp),
            )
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

        ConnectionDot(
            label = connectionState.label,
            connected = connectionState == SyncConnectionState.CONNECTED,
            modifier = Modifier
                .clip(PaShapeTokens.xs)
                .clickable(onClick = onClickConnection)
                .padding(horizontal = 6.dp, vertical = 4.dp),
        )

        Box {
            IconButton(onClick = onOpenAnnouncements) {
                Icon(
                    imageVector = Icons.Outlined.Campaign,
                    contentDescription = "站内公告",
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
            }
            if (hasUnreadAnnouncements) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = 10.dp, end = 10.dp)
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
    drawerOpen: Boolean,
    canRetry: Boolean,
    exportFormats: List<String>,
    savingSkillTurnIds: Set<String>,
    savedSkillTurnIds: Set<String>,
    onMarkResultRead: (String, String) -> Unit,
    onRetryTurn: (String) -> Unit,
    onExportReply: (String, String) -> Unit,
    onSaveSkillDraft: (String) -> Unit,
    onConfirmTransform: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenDocumentLink: (String) -> Unit,
    onOpenArtifact: (Artifact) -> Unit,
    onOpenBill: (String) -> Unit,
    onToast: (String) -> Unit,
) {
    val colors = PaTheme.colors
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    var autoFollow by remember(conversationId) { mutableStateOf(true) }

    val isNearBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            val lastVisible = info.visibleItemsInfo.lastOrNull()?.index ?: 0
            val total = info.totalItemsCount
            total == 0 || lastVisible >= total - 2
        }
    }

    LaunchedEffect(listState.isScrollInProgress, isNearBottom) {
        if (listState.isScrollInProgress) {
            autoFollow = isNearBottom
        } else if (isNearBottom) {
            autoFollow = true
        }
    }

    val lastMessage = messages.lastOrNull()
    val scrollSignal = Triple(messages.size, lastMessage?.content?.length ?: 0, lastMessage?.steps?.size ?: 0)
    LaunchedEffect(conversationId, scrollSignal) {
        if (autoFollow && messages.isNotEmpty()) {
            listState.scrollToItem(messages.lastIndex)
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
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            items(messages, key = { it.id }) { message ->
                if (message.role == "user") {
                    UserMessageBubble(message = message)
                } else {
                    val hasClarificationReply = messages.any {
                        it.turnId == message.turnId && !it.clarificationReplyTo.isNullOrBlank()
                    }
                    AssistantMessageBlock(
                        message = message,
                        canRetry = canRetry,
                        hasClarificationReply = hasClarificationReply,
                        exportFormats = exportFormats,
                        savingSkill = message.turnId in savingSkillTurnIds,
                        savedSkill = message.skill?.draftSaved == true || message.turnId in savedSkillTurnIds,
                        onRetryTurn = { onRetryTurn(message.turnId) },
                        onExportReply = { format -> onExportReply(message.id, format) },
                        onSaveSkillDraft = { onSaveSkillDraft(message.turnId) },
                        onConfirmTransform = onConfirmTransform,
                        onOpenExternalUrl = onOpenExternalUrl,
                        onOpenWebSnapshot = onOpenWebSnapshot,
                        onOpenDocumentLink = onOpenDocumentLink,
                        onOpenArtifact = onOpenArtifact,
                        onOpenBill = onOpenBill,
                        onToast = onToast,
                    )
                }
            }
        }

        AnimatedVisibility(
            visible = !isNearBottom && messages.isNotEmpty(),
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = 12.dp),
        ) {
            SmallFloatingActionButton(
                onClick = {
                    autoFollow = true
                    scope.launch {
                        if (messages.isNotEmpty()) {
                            listState.animateScrollToItem(messages.lastIndex)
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

@Composable
private fun UserMessageBubble(message: Message) {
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
    message: Message,
    canRetry: Boolean,
    hasClarificationReply: Boolean,
    exportFormats: List<String>,
    savingSkill: Boolean,
    savedSkill: Boolean,
    onRetryTurn: () -> Unit,
    onExportReply: (String) -> Unit,
    onSaveSkillDraft: () -> Unit,
    onConfirmTransform: (String) -> Unit,
    onOpenExternalUrl: (String) -> Unit,
    onOpenWebSnapshot: (WebSource) -> Unit,
    onOpenDocumentLink: (String) -> Unit,
    onOpenArtifact: (Artifact) -> Unit,
    onOpenBill: (String) -> Unit,
    onToast: (String) -> Unit,
) {
    val colors = PaTheme.colors
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    var copied by remember(message.id) { mutableStateOf(false) }
    var exportMenuOpen by remember(message.id) { mutableStateOf(false) }

    val status = message.status
    val canExport = status == "completed" &&
        message.content.isNotBlank() &&
        message.clarification == null &&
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
        message.skill?.status != "needs_input" &&
        nonXlsxFormats.isNotEmpty()
    val showRetryTurn = status == "failed" &&
        message.scheduledRunId.isNullOrBlank() &&
        !hasClarificationReply
    val showCopy = status == "completed" && message.content.isNotBlank()
    val hasActions = showCopy || showRetryExport || showExportMenu || !message.billingId.isNullOrBlank() || showRetryTurn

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
        )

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
            TransformDraftSummaryCard(
                draft = draft,
                canConfirm = canRetry,
                onConfirm = { onConfirmTransform(draft.draftId) },
            )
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

                message.billingId?.takeIf { it.isNotBlank() }?.let { billId ->
                    ActionPill(
                        icon = Icons.AutoMirrored.Outlined.ReceiptLong,
                        label = "账单",
                        onClick = { onOpenBill(billId) },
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

@Composable
private fun TransformDraftSummaryCard(
    draft: TransformDraft,
    canConfirm: Boolean,
    onConfirm: () -> Unit,
) {
    val colors = PaTheme.colors
    val statusText = when (draft.status) {
        "executed" -> "已执行生成"
        "superseded" -> "已被新方案替代"
        "failed" -> "执行失败"
        else -> "待确认执行"
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.controlBorder, PaShapeTokens.panel)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = draft.outputFilename.ifBlank { "表格转换方案" },
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
            )
            Text(
                text = statusText,
                style = MaterialTheme.typography.labelMedium,
                color = if (draft.status == "executed") colors.success else colors.secondary,
            )
        }
        draft.summary?.takeIf { it.isNotBlank() }?.let {
            Text(text = it, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
        }
        if (draft.status == "pending") {
            PaPrimaryButton(
                text = "确认生成文件",
                onClick = onConfirm,
                enabled = canConfirm,
            )
        }
    }
}
