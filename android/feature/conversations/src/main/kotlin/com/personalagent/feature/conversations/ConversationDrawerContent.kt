package com.personalagent.feature.conversations

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Storefront
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import coil3.compose.AsyncImage
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.components.BrandHeader
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.CloudProject
import com.personalagent.core.model.ConversationSummary
import com.personalagent.core.model.ProjectSearchHit
import com.personalagent.core.model.ProjectSearchPage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

data class CloudProjectDrawer(
    val projects: List<CloudProject>,
    val create: () -> Unit,
    val settings: (CloudProject) -> Unit,
    val memories: (CloudProject) -> Unit,
    val newConversation: (String) -> Unit,
    val move: (ConversationSummary) -> Unit,
    val switchReference: (ConversationSummary) -> Unit,
    val search: suspend (String, String?, String?) -> Result<ProjectSearchPage>,
    val openSearchHit: (ProjectSearchHit) -> Unit,
)

@Composable
fun ConversationDrawerContent(
    conversations: List<ConversationSummary>,
    selectedConversationId: String,
    disabled: Boolean,
    scheduledTasksEnabled: Boolean,
    accountId: String,
    profileNickname: String = "",
    profileAvatarUrl: String = "",
    onNewConversation: () -> Unit,
    onSelectConversation: (String) -> Unit,
    onRenameConversation: suspend (String, String) -> Result<Unit>,
    onSuggestTitle: suspend (String) -> Result<String>,
    onTogglePin: (ConversationSummary) -> Unit,
    onToggleArchive: (ConversationSummary) -> Unit,
    onOpenScheduledTasks: () -> Unit,
    onOpenFileLibrary: () -> Unit,
    onOpenSkillMarket: () -> Unit,
    onOpenQqSessions: () -> Unit,
    onOpenSettings: () -> Unit,
    onCloseDrawer: () -> Unit,
    modifier: Modifier = Modifier,
    cloud: CloudProjectDrawer? = null,
) {
    val colors = PaTheme.colors
    ModalDrawerSheet(
        modifier = modifier.widthIn(max = 316.dp),
        drawerContainerColor = colors.rail,
        drawerContentColor = colors.ink,
    ) {
        ConversationSidebarBody(
            conversations = conversations,
            cloud = cloud,
            selectedConversationId = selectedConversationId,
            disabled = disabled,
            scheduledTasksEnabled = scheduledTasksEnabled,
            accountId = accountId,
            profileNickname = profileNickname,
            profileAvatarUrl = profileAvatarUrl,
            showCloseButton = true,
            onNewConversation = onNewConversation,
            onSelectConversation = onSelectConversation,
            onRenameConversation = onRenameConversation,
            onSuggestTitle = onSuggestTitle,
            onTogglePin = onTogglePin,
            onToggleArchive = onToggleArchive,
            onOpenScheduledTasks = onOpenScheduledTasks,
            onOpenFileLibrary = onOpenFileLibrary,
            onOpenSkillMarket = onOpenSkillMarket,
            onOpenQqSessions = onOpenQqSessions,
            onOpenSettings = onOpenSettings,
            onCloseDrawer = onCloseDrawer,
        )
    }
}

@Composable
fun ConversationPermanentSidebar(
    conversations: List<ConversationSummary>,
    selectedConversationId: String,
    disabled: Boolean,
    scheduledTasksEnabled: Boolean,
    accountId: String,
    profileNickname: String = "",
    profileAvatarUrl: String = "",
    onNewConversation: () -> Unit,
    onSelectConversation: (String) -> Unit,
    onRenameConversation: suspend (String, String) -> Result<Unit>,
    onSuggestTitle: suspend (String) -> Result<String>,
    onTogglePin: (ConversationSummary) -> Unit,
    onToggleArchive: (ConversationSummary) -> Unit,
    onOpenScheduledTasks: () -> Unit,
    onOpenFileLibrary: () -> Unit,
    onOpenSkillMarket: () -> Unit,
    onOpenQqSessions: () -> Unit,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier,
    cloud: CloudProjectDrawer? = null,
) {
    Box(
        modifier = modifier
            .width(300.dp)
            .fillMaxHeight()
            .background(PaTheme.colors.rail),
    ) {
        ConversationSidebarBody(
            conversations = conversations,
            cloud = cloud,
            selectedConversationId = selectedConversationId,
            disabled = disabled,
            scheduledTasksEnabled = scheduledTasksEnabled,
            accountId = accountId,
            profileNickname = profileNickname,
            profileAvatarUrl = profileAvatarUrl,
            showCloseButton = false,
            onNewConversation = onNewConversation,
            onSelectConversation = onSelectConversation,
            onRenameConversation = onRenameConversation,
            onSuggestTitle = onSuggestTitle,
            onTogglePin = onTogglePin,
            onToggleArchive = onToggleArchive,
            onOpenScheduledTasks = onOpenScheduledTasks,
            onOpenFileLibrary = onOpenFileLibrary,
            onOpenSkillMarket = onOpenSkillMarket,
            onOpenQqSessions = onOpenQqSessions,
            onOpenSettings = onOpenSettings,
            onCloseDrawer = {},
        )
    }
}

@Composable
private fun ConversationSidebarBody(
    conversations: List<ConversationSummary>,
    cloud: CloudProjectDrawer?,
    selectedConversationId: String,
    disabled: Boolean,
    scheduledTasksEnabled: Boolean,
    accountId: String,
    profileNickname: String,
    profileAvatarUrl: String,
    showCloseButton: Boolean,
    onNewConversation: () -> Unit,
    onSelectConversation: (String) -> Unit,
    onRenameConversation: suspend (String, String) -> Result<Unit>,
    onSuggestTitle: suspend (String) -> Result<String>,
    onTogglePin: (ConversationSummary) -> Unit,
    onToggleArchive: (ConversationSummary) -> Unit,
    onOpenScheduledTasks: () -> Unit,
    onOpenFileLibrary: () -> Unit,
    onOpenSkillMarket: () -> Unit,
    onOpenQqSessions: () -> Unit,
    onOpenSettings: () -> Unit,
    onCloseDrawer: () -> Unit,
) {
    val colors = PaTheme.colors
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var showArchived by rememberSaveable { mutableStateOf(false) }
    var renamingItem by remember { mutableStateOf<ConversationSummary?>(null) }

    var projectScope by rememberSaveable { mutableStateOf<String?>(null) }
    val selectedProject = cloud?.projects?.firstOrNull { it.id == projectScope }
    val projectSearch = cloud != null && searchQuery.isNotBlank()
    var found by remember { mutableStateOf<ProjectSearchPage?>(null) }
    var searchError by remember { mutableStateOf<String?>(null) }
    var moreLoading by remember { mutableStateOf(false) }
    var searchRetry by remember { mutableStateOf(0) }
    val projectScopeId = selectedProject?.id
    val projectQuery = searchQuery.trim()
    val scope = rememberCoroutineScope()
    LaunchedEffect(projectQuery, projectScopeId, searchRetry) {
        found = null
        searchError = null
        moreLoading = false
        if (cloud != null && projectQuery.isNotBlank()) {
            delay(220)
            cloud.search(projectQuery, projectScopeId, null)
                .onSuccess { found = it }
                .onFailure { searchError = it.message ?: "搜索失败，请重试。" }
        }
    }

    val grouped = remember(conversations, searchQuery, cloud != null) {
        groupConversations(if (cloud == null) conversations else conversations.filter { it.projectId == null }, searchQuery)
    }
    val archivedExpanded = showArchived || (searchQuery.isNotBlank() && grouped.archived.isNotEmpty())

    Column(
        modifier = Modifier
            .fillMaxHeight()
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 8.dp, top = 10.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            BrandHeader(markSize = 26.dp)
            if (showCloseButton) {
                IconButton(onClick = onCloseDrawer) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "收起会话列表",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.control)
                        .background(colors.surface)
                        .border(1.dp, colors.controlBorder, PaShapeTokens.control)
                        .clickable(enabled = !disabled) {
                            onNewConversation()
                            onCloseDrawer()
                        }
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Add,
                        contentDescription = null,
                        tint = colors.ink,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = "新建对话",
                        style = MaterialTheme.typography.labelLarge,
                        color = colors.ink,
                    )
                }

                Spacer(modifier = Modifier.height(2.dp))

                if (scheduledTasksEnabled) {
                    DrawerShortcutRow(
                        icon = Icons.Outlined.Schedule,
                        label = "定时任务",
                        onClick = {
                            onOpenScheduledTasks()
                            onCloseDrawer()
                        },
                    )
                }
                DrawerShortcutRow(
                    icon = Icons.Outlined.FolderOpen,
                    label = "文件库",
                    onClick = {
                        onOpenFileLibrary()
                        onCloseDrawer()
                    },
                )
                DrawerShortcutRow(
                    icon = Icons.Outlined.Storefront,
                    label = "技能市场",
                    onClick = {
                        onOpenSkillMarket()
                        onCloseDrawer()
                    },
                )
                DrawerShortcutRow(
                    icon = Icons.Outlined.Forum,
                    label = "QQ 会话",
                    onClick = {
                        onOpenQqSessions()
                        onCloseDrawer()
                    },
                )
            }

            Spacer(modifier = Modifier.height(4.dp))

            DrawerSearchField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
            )

            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                if (projectSearch && cloud != null) {
                    if (selectedProject != null) item {
                        DrawerShortcutRow(Icons.Outlined.Close, "搜索范围 · ${selectedProject.name}") { projectScope = null }
                    }
                    if (searchError != null) item {
                        Column(Modifier.padding(8.dp)) {
                            Text(searchError.orEmpty(), color = colors.danger)
                            PaSecondaryButton("重试", onClick = { searchRetry++ })
                        }
                    }
                    if (found == null && searchError == null) item { DrawerSectionHeader("正在搜索…") }
                    if (found?.items?.isEmpty() == true) item { DrawerSectionHeader("没有匹配的会话或消息") }
                    items(found?.items.orEmpty(), key = { "hit-${it.messageId ?: it.conversationId}" }) { hit ->
                        Column(
                            Modifier.fillMaxWidth().clickable(enabled = !disabled) {
                                cloud.openSearchHit(hit)
                                onCloseDrawer()
                            }.padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Text(hit.conversationTitle, style = MaterialTheme.typography.labelLarge, color = colors.ink)
                            hit.projectName?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = colors.secondary) }
                            if (hit.type == "message") Text(hit.snippet, style = MaterialTheme.typography.bodySmall, color = colors.secondary,
                                maxLines = 3, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    found?.nextCursor?.let { cursor ->
                        item(key = "search-more") {
                            PaSecondaryButton(text = if (moreLoading) "加载中…" else "加载更多", enabled = !moreLoading, onClick = {
                                moreLoading = true
                                scope.launch {
                                    cloud.search(projectQuery, projectScopeId, cursor).onSuccess { page ->
                                        if (found?.nextCursor == cursor) found = page.copy(items = (found?.items.orEmpty() + page.items)
                                            .distinctBy { it.messageId ?: it.conversationId })
                                    }.onFailure { err ->
                                        if (found?.nextCursor == cursor) searchError = err.message ?: "加载失败，请重试。"
                                    }
                                    moreLoading = false
                                }
                            })
                        }
                    }
                    return@LazyColumn
                }
                if (cloud != null) {
                    item(key = "project-create") { DrawerShortcutRow(Icons.Outlined.Add, "新建项目", cloud.create) }
                    cloud.projects.forEach { project ->
                        item(key = "project-${project.id}") {
                            val expanded = projectScopeId == project.id
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.weight(1f)) {
                                    DrawerShortcutRow(
                                        Icons.Outlined.FolderOpen,
                                        project.name + if (project.archived) "（已归档）" else "",
                                    ) { projectScope = if (expanded) null else project.id }
                                }
                                IconButton(onClick = { cloud.settings(project) }, enabled = !disabled) {
                                    Icon(Icons.Outlined.Settings, "项目设置 · ${project.name}", tint = colors.secondary)
                                }
                            }
                        }
                        if (projectScopeId == project.id) {
                            item(key = "project-actions-${project.id}") {
                                Column(Modifier.padding(start = 12.dp)) {
                                    if (!project.archived) DrawerShortcutRow(Icons.Outlined.Add, "新建项目会话") {
                                        cloud.newConversation(project.id)
                                        onCloseDrawer()
                                    }
                                    DrawerShortcutRow(Icons.Outlined.AutoAwesome, "项目记忆") { cloud.memories(project) }
                                }
                            }
                            items(conversations.filter { it.projectId == project.id }, key = { "project-member-${it.id}" }) { item ->
                                ConversationRow(
                                    item = item,
                                    selected = item.id == selectedConversationId,
                                    disabled = disabled,
                                    onClick = {
                                        onSelectConversation(item.id)
                                        onCloseDrawer()
                                    },
                                    onRename = { renamingItem = item },
                                    onTogglePin = { onTogglePin(item) },
                                    onToggleArchive = { onToggleArchive(item) },
                                    onMove = { cloud.move(item) },
                                    onReference = { cloud.switchReference(item) },
                                )
                            }
                        }
                    }
                }
                if (grouped.pinned.isNotEmpty()) {
                    item(key = "section-pinned") {
                        DrawerSectionHeader("置顶")
                    }
                    items(grouped.pinned, key = { "pinned-${it.id}" }) { item ->
                        ConversationRow(
                            item = item,
                            selected = item.id == selectedConversationId,
                            disabled = disabled,
                            onClick = {
                                onSelectConversation(item.id)
                                onCloseDrawer()
                            },
                            onRename = { renamingItem = item },
                            onTogglePin = { onTogglePin(item) },
                            onToggleArchive = { onToggleArchive(item) },
                            onMove = cloud?.let { { it.move(item) } },
                        )
                    }
                }

                item(key = "section-recent") {
                    DrawerSectionHeader(if (cloud == null) "会话" else "独立会话")
                }

                if (grouped.totalRecent == 0) {
                    item(key = "recent-empty") {
                        Text(
                            text = if (searchQuery.isNotBlank()) "没有匹配的会话" else "暂无最近会话",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.secondary,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        )
                    }
                } else {
                    val showBucketLabels = grouped.recentByBucket.size > 1
                    grouped.recentByBucket.forEach { (bucket, items) ->
                        if (showBucketLabels) {
                            item(key = "bucket-${bucket.name}") {
                                Text(
                                    text = bucket.label,
                                    style = MaterialTheme.typography.labelMedium,
                                    color = colors.secondary,
                                    modifier = Modifier.padding(
                                        start = 12.dp,
                                        end = 12.dp,
                                        top = 8.dp,
                                        bottom = 2.dp,
                                    ),
                                )
                            }
                        }
                        items(items, key = { "recent-${it.id}" }) { item ->
                            ConversationRow(
                                item = item,
                                selected = item.id == selectedConversationId,
                                disabled = disabled,
                                onClick = {
                                    onSelectConversation(item.id)
                                    onCloseDrawer()
                                },
                                onRename = { renamingItem = item },
                                onTogglePin = { onTogglePin(item) },
                                onToggleArchive = { onToggleArchive(item) },
                                onMove = cloud?.let { { it.move(item) } },
                            )
                        }
                    }
                }

                item(key = "archive-toggle") {
                    Spacer(modifier = Modifier.height(6.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.control)
                            .clickable { showArchived = !showArchived }
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = if (archivedExpanded) Icons.Outlined.ExpandMore else Icons.Outlined.ChevronRight,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(16.dp),
                        )
                        Icon(
                            imageVector = Icons.Outlined.Archive,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(15.dp),
                        )
                        Text(
                            text = buildString {
                                append("已归档")
                                if (grouped.archived.isNotEmpty()) {
                                    append(" (")
                                    append(grouped.archived.size)
                                    append(")")
                                }
                            },
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.secondary,
                        )
                    }
                }

                if (archivedExpanded) {
                    if (grouped.archived.isEmpty()) {
                        item(key = "archived-empty") {
                            Text(
                                text = "暂无已归档对话。",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                            )
                        }
                    } else {
                        items(grouped.archived, key = { "archived-${it.id}" }) { item ->
                            ConversationRow(
                                item = item,
                                selected = item.id == selectedConversationId,
                                disabled = disabled,
                                onClick = {
                                    onSelectConversation(item.id)
                                    onCloseDrawer()
                                },
                                onRename = { renamingItem = item },
                                onTogglePin = { onTogglePin(item) },
                                onToggleArchive = { onToggleArchive(item) },
                                onMove = cloud?.let { { it.move(item) } },
                            )
                        }
                    }
                }
            }

            HorizontalDivider(color = colors.divider)

            DrawerFooter(
                displayName = profileNickname.ifBlank { accountId.ifBlank { "当前账号" } },
                avatarUrl = profileAvatarUrl,
                onOpenSettings = {
                    onCloseDrawer()
                    onOpenSettings()
                },
            )
    }

    renamingItem?.let { target ->
        RenameConversationDialog(
            conversation = target,
            onSuggestTitle = { onSuggestTitle(target.id) },
            onSave = { newTitle -> onRenameConversation(target.id, newTitle) },
            onDismiss = { renamingItem = null },
        )
    }
}

@Composable
private fun DrawerShortcutRow(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.secondary,
            modifier = Modifier.size(17.dp),
        )
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = colors.ink,
        )
    }
}

@Composable
private fun DrawerSearchField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.control)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = Icons.Outlined.Search,
            contentDescription = null,
            tint = colors.secondary,
            modifier = Modifier.size(16.dp),
        )
        Box(modifier = Modifier.weight(1f)) {
            if (value.isEmpty()) {
                Text(
                    text = "搜索对话…",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.secondary,
                )
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.ink),
                cursorBrush = SolidColor(colors.ink),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (value.isNotEmpty()) {
            Icon(
                imageVector = Icons.Outlined.Close,
                contentDescription = "清除搜索",
                tint = colors.secondary,
                modifier = Modifier
                    .size(16.dp)
                    .clip(CircleShape)
                    .clickable { onValueChange("") },
            )
        }
    }
}

@Composable
private fun DrawerSectionHeader(title: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = PaTheme.colors.secondary,
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
    )
}

@Composable
private fun ConversationRow(
    item: ConversationSummary,
    selected: Boolean,
    disabled: Boolean,
    onClick: () -> Unit,
    onRename: () -> Unit,
    onTogglePin: () -> Unit,
    onToggleArchive: () -> Unit,
    onMove: (() -> Unit)? = null,
    onReference: (() -> Unit)? = null,
) {
    val colors = PaTheme.colors
    var menuExpanded by remember { mutableStateOf(false) }
    val activityStatus = item.activeStatus ?: item.unreadResult?.status
    val activityLabel = when (activityStatus) {
        "queued" -> "排队中"
        "generating" -> "运行中"
        "completed" -> "有新回复"
        "failed" -> "执行失败"
        else -> null
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(if (selected) colors.accentSoft else Color.Transparent)
            .clickable(enabled = !disabled, onClick = onClick)
            .padding(start = 10.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = if (item.pinned) Icons.Outlined.PushPin else Icons.Outlined.ChatBubbleOutline,
            contentDescription = null,
            tint = if (selected) colors.ink else colors.secondary,
            modifier = Modifier.size(15.dp),
        )
        Spacer(modifier = Modifier.width(8.dp))
        Text(
            text = item.title.ifBlank { "未命名对话" },
            style = MaterialTheme.typography.bodyMedium.copy(
                fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
            ),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .weight(1f)
                .semantics {
                    if (activityLabel != null) {
                        contentDescription = "${item.title} · $activityLabel"
                    }
                },
        )
        if (activityStatus != null) {
            Spacer(modifier = Modifier.width(6.dp))
            ActivityIndicator(status = activityStatus)
        }
        Box {
            IconButton(
                onClick = { menuExpanded = true },
                modifier = Modifier.size(30.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.MoreHoriz,
                    contentDescription = "对话操作：${item.title}",
                    tint = colors.secondary,
                    modifier = Modifier.size(16.dp),
                )
            }
            DropdownMenu(
                expanded = menuExpanded,
                onDismissRequest = { menuExpanded = false },
                containerColor = colors.surface,
            ) {
                DropdownMenuItem(
                    text = { Text("重命名", color = colors.ink) },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Outlined.Edit,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                    onClick = {
                        menuExpanded = false
                        onRename()
                    },
                )
                if (!item.archived) {
                    DropdownMenuItem(
                        text = { Text(if (item.pinned) "取消置顶" else "置顶", color = colors.ink) },
                        leadingIcon = {
                            Icon(
                                imageVector = Icons.Outlined.PushPin,
                                contentDescription = null,
                                tint = colors.secondary,
                                modifier = Modifier.size(16.dp),
                            )
                        },
                        onClick = {
                            menuExpanded = false
                            onTogglePin()
                        },
                    )
                }
                if (onMove != null) DropdownMenuItem(
                    text = { Text("移动会话", color = colors.ink) },
                    enabled = item.activeStatus == null,
                    onClick = { menuExpanded = false; onMove() },
                )
                if (onReference != null) DropdownMenuItem(
                    text = { Text(if (item.projectReferenceEnabled) "关闭项目引用" else "允许项目引用", color = colors.ink) },
                    onClick = { menuExpanded = false; onReference() },
                )
                DropdownMenuItem(
                    text = { Text(if (item.archived) "取消归档" else "归档", color = colors.ink) },
                    leadingIcon = {
                        Icon(
                            imageVector = if (item.archived) Icons.Outlined.Unarchive else Icons.Outlined.Archive,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                    onClick = {
                        menuExpanded = false
                        onToggleArchive()
                    },
                )
            }
        }
    }
}

@Composable
private fun ActivityIndicator(status: String) {
    val colors = PaTheme.colors
    when (status) {
        "queued" -> Icon(
            imageVector = Icons.Outlined.Schedule,
            contentDescription = "排队中",
            tint = colors.secondary,
            modifier = Modifier.size(14.dp),
        )
        "generating" -> CircularProgressIndicator(
            modifier = Modifier.size(13.dp),
            strokeWidth = 1.8.dp,
            color = colors.ink,
        )
        "completed" -> Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(colors.success),
        )
        "failed" -> Icon(
            imageVector = Icons.Outlined.ErrorOutline,
            contentDescription = "执行失败",
            tint = colors.danger,
            modifier = Modifier.size(14.dp),
        )
    }
}

@Composable
private fun DrawerFooter(
    displayName: String,
    avatarUrl: String,
    onOpenSettings: () -> Unit,
) {
    val colors = PaTheme.colors
    var failedAvatar by remember { mutableStateOf("") }
    val initial = displayName.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "U"

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 10.dp)
            .clip(PaShapeTokens.control)
            .clickable(onClick = onOpenSettings)
            .padding(horizontal = 8.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(32.dp)
                .clip(CircleShape)
                .background(colors.accent),
            contentAlignment = Alignment.Center,
        ) {
            if (avatarUrl.isNotBlank() && failedAvatar != avatarUrl) {
                AsyncImage(
                    model = avatarUrl,
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    onError = { failedAvatar = avatarUrl },
                    modifier = Modifier.size(32.dp).clip(CircleShape),
                )
            } else {
                Text(
                    text = initial,
                    color = colors.onAccent,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                text = displayName,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = "设置与更新日志",
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Icon(
            imageVector = Icons.Outlined.Settings,
            contentDescription = "打开设置",
            tint = colors.secondary,
            modifier = Modifier.size(19.dp),
        )
    }
}

@Composable
private fun RenameConversationDialog(
    conversation: ConversationSummary,
    onSuggestTitle: suspend () -> Result<String>,
    onSave: suspend (String) -> Result<Unit>,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    var title by rememberSaveable(conversation.id) { mutableStateOf(conversation.title) }
    var suggestion by remember(conversation.id) { mutableStateOf<String?>(null) }
    var suggestionStatus by remember(conversation.id) { mutableStateOf("正在拟写参考标题…") }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(conversation.id) {
        onSuggestTitle()
            .onSuccess { suggested ->
                suggestion = suggested.takeIf { it.isNotBlank() }
                suggestionStatus = if (suggestion == null) "暂无参考标题" else ""
            }
            .onFailure {
                suggestionStatus = "暂无参考标题"
            }
    }

    fun submit() {
        val trimmed = title.trim()
        if (trimmed.isEmpty()) {
            error = "请输入对话标题。"
            return
        }
        if (saving) return
        scope.launch {
            saving = true
            error = null
            onSave(trimmed)
                .onSuccess { onDismiss() }
                .onFailure { err -> error = err.message ?: "无法保存对话，请重试。" }
            saving = false
        }
    }

    AlertDialog(
        onDismissRequest = { if (!saving) onDismiss() },
        shape = PaShapeTokens.dialog,
        containerColor = colors.surface,
        titleContentColor = colors.ink,
        title = {
            Text(text = "重命名对话", style = MaterialTheme.typography.titleMedium)
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                PaTextField(
                    label = "对话标题",
                    value = title,
                    onValueChange = {
                        if (it.length <= 200) {
                            title = it
                            error = null
                        }
                    },
                    enabled = !saving,
                    errorText = error,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submit() }),
                )
                if (suggestionStatus.isNotEmpty()) {
                    Text(
                        text = suggestionStatus,
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
                suggestion?.let { suggested ->
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.AutoAwesome,
                                contentDescription = null,
                                tint = colors.secondary,
                                modifier = Modifier.size(13.dp),
                            )
                            Text(
                                text = "参考标题",
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.secondary,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(PaShapeTokens.control)
                                .background(colors.rail)
                                .border(1.dp, colors.divider, PaShapeTokens.control)
                                .clickable(enabled = !saving) {
                                    title = suggested
                                    error = null
                                }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        ) {
                            Text(
                                text = suggested,
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.ink,
                            )
                        }
                    }
                }
            }
        },
        dismissButton = {
            PaSecondaryButton(text = "取消", onClick = onDismiss, enabled = !saving)
        },
        confirmButton = {
            PaPrimaryButton(text = "保存", onClick = ::submit, enabled = !saving, loading = saving)
        },
    )
}
