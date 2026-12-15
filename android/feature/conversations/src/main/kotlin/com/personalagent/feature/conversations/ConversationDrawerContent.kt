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
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.outlined.AccountBalanceWallet
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.MoreHoriz
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Podcasts
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Storefront
import androidx.compose.material.icons.outlined.Tune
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
import com.personalagent.core.designsystem.components.PaConfirmDialog
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.components.ThemePreferenceSwitcher
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ConversationSummary
import com.personalagent.core.model.ThemePreference
import kotlinx.coroutines.launch

@Composable
fun ConversationDrawerContent(
    conversations: List<ConversationSummary>,
    selectedConversationId: String,
    disabled: Boolean,
    scheduledTasksEnabled: Boolean,
    accountId: String,
    profileNickname: String = "",
    profileAvatarUrl: String = "",
    walletEnabled: Boolean = false,
    selfServiceEnabled: Boolean,
    themePreference: ThemePreference,
    signingOut: Boolean,
    onSelectTheme: (ThemePreference) -> Unit,
    onNewConversation: () -> Unit,
    onSelectConversation: (String) -> Unit,
    onRenameConversation: suspend (String, String) -> Result<Unit>,
    onSuggestTitle: suspend (String) -> Result<String>,
    onTogglePin: (ConversationSummary) -> Unit,
    onToggleArchive: (ConversationSummary) -> Unit,
    onOpenScheduledTasks: () -> Unit,
    onOpenSkillMarket: () -> Unit,
    onOpenQqSessions: () -> Unit,
    onOpenProfile: () -> Unit = {},
    onOpenPreferences: () -> Unit = {},
    onOpenQqSettings: () -> Unit = {},
    onOpenWallet: () -> Unit = {},
    onChangePassword: () -> Unit,
    onSignOut: () -> Unit,
    onCloseDrawer: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    ModalDrawerSheet(
        modifier = modifier.widthIn(max = 316.dp),
        drawerContainerColor = colors.rail,
        drawerContentColor = colors.ink,
    ) {
        ConversationSidebarBody(
            conversations = conversations,
            selectedConversationId = selectedConversationId,
            disabled = disabled,
            scheduledTasksEnabled = scheduledTasksEnabled,
            accountId = accountId,
            profileNickname = profileNickname,
            profileAvatarUrl = profileAvatarUrl,
            walletEnabled = walletEnabled,
            selfServiceEnabled = selfServiceEnabled,
            themePreference = themePreference,
            signingOut = signingOut,
            showCloseButton = true,
            onSelectTheme = onSelectTheme,
            onNewConversation = onNewConversation,
            onSelectConversation = onSelectConversation,
            onRenameConversation = onRenameConversation,
            onSuggestTitle = onSuggestTitle,
            onTogglePin = onTogglePin,
            onToggleArchive = onToggleArchive,
            onOpenScheduledTasks = onOpenScheduledTasks,
            onOpenSkillMarket = onOpenSkillMarket,
            onOpenQqSessions = onOpenQqSessions,
            onOpenProfile = onOpenProfile,
            onOpenPreferences = onOpenPreferences,
            onOpenQqSettings = onOpenQqSettings,
            onOpenWallet = onOpenWallet,
            onChangePassword = onChangePassword,
            onSignOut = onSignOut,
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
    walletEnabled: Boolean = false,
    selfServiceEnabled: Boolean,
    themePreference: ThemePreference,
    signingOut: Boolean,
    onSelectTheme: (ThemePreference) -> Unit,
    onNewConversation: () -> Unit,
    onSelectConversation: (String) -> Unit,
    onRenameConversation: suspend (String, String) -> Result<Unit>,
    onSuggestTitle: suspend (String) -> Result<String>,
    onTogglePin: (ConversationSummary) -> Unit,
    onToggleArchive: (ConversationSummary) -> Unit,
    onOpenScheduledTasks: () -> Unit,
    onOpenSkillMarket: () -> Unit,
    onOpenQqSessions: () -> Unit,
    onOpenProfile: () -> Unit = {},
    onOpenPreferences: () -> Unit = {},
    onOpenQqSettings: () -> Unit = {},
    onOpenWallet: () -> Unit = {},
    onChangePassword: () -> Unit,
    onSignOut: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .width(300.dp)
            .fillMaxHeight()
            .background(PaTheme.colors.rail),
    ) {
        ConversationSidebarBody(
            conversations = conversations,
            selectedConversationId = selectedConversationId,
            disabled = disabled,
            scheduledTasksEnabled = scheduledTasksEnabled,
            accountId = accountId,
            profileNickname = profileNickname,
            profileAvatarUrl = profileAvatarUrl,
            walletEnabled = walletEnabled,
            selfServiceEnabled = selfServiceEnabled,
            themePreference = themePreference,
            signingOut = signingOut,
            showCloseButton = false,
            onSelectTheme = onSelectTheme,
            onNewConversation = onNewConversation,
            onSelectConversation = onSelectConversation,
            onRenameConversation = onRenameConversation,
            onSuggestTitle = onSuggestTitle,
            onTogglePin = onTogglePin,
            onToggleArchive = onToggleArchive,
            onOpenScheduledTasks = onOpenScheduledTasks,
            onOpenSkillMarket = onOpenSkillMarket,
            onOpenQqSessions = onOpenQqSessions,
            onOpenProfile = onOpenProfile,
            onOpenPreferences = onOpenPreferences,
            onOpenQqSettings = onOpenQqSettings,
            onOpenWallet = onOpenWallet,
            onChangePassword = onChangePassword,
            onSignOut = onSignOut,
            onCloseDrawer = {},
        )
    }
}

@Composable
private fun ConversationSidebarBody(
    conversations: List<ConversationSummary>,
    selectedConversationId: String,
    disabled: Boolean,
    scheduledTasksEnabled: Boolean,
    accountId: String,
    profileNickname: String,
    profileAvatarUrl: String,
    walletEnabled: Boolean,
    selfServiceEnabled: Boolean,
    themePreference: ThemePreference,
    signingOut: Boolean,
    showCloseButton: Boolean,
    onSelectTheme: (ThemePreference) -> Unit,
    onNewConversation: () -> Unit,
    onSelectConversation: (String) -> Unit,
    onRenameConversation: suspend (String, String) -> Result<Unit>,
    onSuggestTitle: suspend (String) -> Result<String>,
    onTogglePin: (ConversationSummary) -> Unit,
    onToggleArchive: (ConversationSummary) -> Unit,
    onOpenScheduledTasks: () -> Unit,
    onOpenSkillMarket: () -> Unit,
    onOpenQqSessions: () -> Unit,
    onOpenProfile: () -> Unit,
    onOpenPreferences: () -> Unit,
    onOpenQqSettings: () -> Unit,
    onOpenWallet: () -> Unit,
    onChangePassword: () -> Unit,
    onSignOut: () -> Unit,
    onCloseDrawer: () -> Unit,
) {
    val colors = PaTheme.colors
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var showArchived by rememberSaveable { mutableStateOf(false) }
    var renamingItem by remember { mutableStateOf<ConversationSummary?>(null) }
    var confirmSignOut by remember { mutableStateOf(false) }

    val grouped = remember(conversations, searchQuery) {
        groupConversations(conversations, searchQuery)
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
                        )
                    }
                }

                item(key = "section-recent") {
                    DrawerSectionHeader("会话")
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
                            )
                        }
                    }
                }
            }

            HorizontalDivider(color = colors.divider)

            DrawerFooter(
                displayName = profileNickname.ifBlank { accountId.ifBlank { "当前账号" } },
                avatarUrl = profileAvatarUrl,
                walletEnabled = walletEnabled,
                selfServiceEnabled = selfServiceEnabled,
                themePreference = themePreference,
                signingOut = signingOut,
                onSelectTheme = onSelectTheme,
                onOpenProfile = {
                    onCloseDrawer()
                    onOpenProfile()
                },
                onOpenPreferences = {
                    onCloseDrawer()
                    onOpenPreferences()
                },
                onOpenQqSettings = {
                    onCloseDrawer()
                    onOpenQqSettings()
                },
                onOpenWallet = {
                    onCloseDrawer()
                    onOpenWallet()
                },
                onChangePassword = {
                    onCloseDrawer()
                    onChangePassword()
                },
                onRequestSignOut = { confirmSignOut = true },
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

    if (confirmSignOut) {
        PaConfirmDialog(
            title = "退出登录",
            message = "确定要退出当前账号吗？退出后需要重新输入密码登录。",
            confirmLabel = "退出登录",
            danger = true,
            busy = signingOut,
            onConfirm = {
                confirmSignOut = false
                onSignOut()
            },
            onDismiss = { confirmSignOut = false },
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
    walletEnabled: Boolean,
    selfServiceEnabled: Boolean,
    themePreference: ThemePreference,
    signingOut: Boolean,
    onSelectTheme: (ThemePreference) -> Unit,
    onOpenProfile: () -> Unit,
    onOpenPreferences: () -> Unit,
    onOpenQqSettings: () -> Unit,
    onOpenWallet: () -> Unit,
    onChangePassword: () -> Unit,
    onRequestSignOut: () -> Unit,
) {
    val colors = PaTheme.colors
    var accountMenuOpen by remember { mutableStateOf(false) }
    var failedAvatar by remember { mutableStateOf("") }
    val initial = displayName.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "U"

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "外观",
                style = MaterialTheme.typography.labelMedium,
                color = colors.secondary,
            )
            ThemePreferenceSwitcher(
                current = themePreference,
                onSelect = onSelectTheme,
            )
        }

        Box {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .clickable(enabled = !signingOut) { accountMenuOpen = true }
                    .padding(horizontal = 6.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(28.dp)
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
                            modifier = Modifier.size(28.dp).clip(CircleShape),
                        )
                    } else {
                        Text(
                            text = initial,
                            color = colors.onAccent,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
                Text(
                    text = displayName,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Icon(
                    imageVector = Icons.Outlined.MoreHoriz,
                    contentDescription = "账号菜单",
                    tint = colors.secondary,
                    modifier = Modifier.size(18.dp),
                )
            }

            DropdownMenu(
                expanded = accountMenuOpen,
                onDismissRequest = { accountMenuOpen = false },
                containerColor = colors.surface,
            ) {
                DropdownMenuItem(
                    text = { Text("编辑资料", color = colors.ink) },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Outlined.Person,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                    onClick = {
                        accountMenuOpen = false
                        onOpenProfile()
                    },
                )
                DropdownMenuItem(
                    text = { Text("个人偏好", color = colors.ink) },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Outlined.Tune,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                    onClick = {
                        accountMenuOpen = false
                        onOpenPreferences()
                    },
                )
                DropdownMenuItem(
                    text = { Text("IM 接入", color = colors.ink) },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Outlined.Podcasts,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                    onClick = {
                        accountMenuOpen = false
                        onOpenQqSettings()
                    },
                )
                if (walletEnabled) {
                    DropdownMenuItem(
                        text = { Text("余额与用量", color = colors.ink) },
                        leadingIcon = {
                            Icon(
                                imageVector = Icons.Outlined.AccountBalanceWallet,
                                contentDescription = null,
                                tint = colors.secondary,
                                modifier = Modifier.size(16.dp),
                            )
                        },
                        onClick = {
                            accountMenuOpen = false
                            onOpenWallet()
                        },
                    )
                }
                if (selfServiceEnabled) {
                    DropdownMenuItem(
                        text = { Text("修改密码", color = colors.ink) },
                        leadingIcon = {
                            Icon(
                                imageVector = Icons.Outlined.Key,
                                contentDescription = null,
                                tint = colors.secondary,
                                modifier = Modifier.size(16.dp),
                            )
                        },
                        onClick = {
                            accountMenuOpen = false
                            onChangePassword()
                        },
                    )
                }
                DropdownMenuItem(
                    text = { Text("退出登录", color = colors.danger) },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.Logout,
                            contentDescription = null,
                            tint = colors.danger,
                            modifier = Modifier.size(16.dp),
                        )
                    },
                    onClick = {
                        accountMenuOpen = false
                        onRequestSignOut()
                    },
                )
            }
        }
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
