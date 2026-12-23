package com.personalagent.feature.profile

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.outlined.AccountBalanceWallet
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.MailOutline
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Podcasts
import androidx.compose.material.icons.outlined.SystemUpdate
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import com.personalagent.core.designsystem.components.PaConfirmDialog
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.ThemePreferenceSwitcher
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.AppChangelogParser
import com.personalagent.core.model.AppChangelogRelease
import com.personalagent.core.model.ThemePreference

@Composable
fun SettingsScreen(
    displayName: String,
    accountId: String,
    avatarUrl: String,
    walletEnabled: Boolean,
    mcpAvailable: Boolean,
    mcpEnabledCount: Int,
    selfServiceEnabled: Boolean,
    themePreference: ThemePreference,
    currentVersionName: String,
    currentVersionCode: Int,
    latestChangelogVersion: String?,
    checkingUpdate: Boolean,
    updateStatusLabel: String? = null,
    signingOut: Boolean,
    onSelectTheme: (ThemePreference) -> Unit,
    onOpenProfile: () -> Unit,
    onOpenPreferences: () -> Unit,
    onOpenMailboxSettings: () -> Unit,
    onOpenQqSettings: () -> Unit,
    onOpenMcpSettings: () -> Unit,
    onOpenWallet: () -> Unit,
    onChangePassword: () -> Unit,
    onOpenChangelog: () -> Unit,
    onCheckUpdate: () -> Unit,
    onSignOut: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    var confirmSignOut by remember { mutableStateOf(false) }
    var failedAvatar by remember { mutableStateOf("") }
    val safeName = displayName.ifBlank { accountId.ifBlank { "当前账号" } }
    val initial = safeName.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "U"

    Column(modifier = modifier.fillMaxSize().background(colors.canvas)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = "返回对话",
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = "设置",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
        }
        HorizontalDivider(color = colors.divider)

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            item(key = "section-account") {
                SettingsSection(title = "账号") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = !signingOut, onClick = onOpenProfile)
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(CircleShape)
                                .background(colors.accent),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (avatarUrl.isNotBlank() && failedAvatar != avatarUrl) {
                                AsyncImage(
                                    model = avatarUrl,
                                    contentDescription = "用户头像",
                                    contentScale = ContentScale.Crop,
                                    onError = { failedAvatar = avatarUrl },
                                    modifier = Modifier.size(40.dp).clip(CircleShape),
                                )
                            } else {
                                Text(
                                    text = initial,
                                    color = colors.onAccent,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = safeName,
                                style = MaterialTheme.typography.bodyLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = "编辑头像与昵称",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        }
                        Icon(
                            imageVector = Icons.Outlined.ChevronRight,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }

                    if (walletEnabled) {
                        HorizontalDivider(color = colors.divider, modifier = Modifier.padding(start = 46.dp))
                        SettingsNavRow(
                            icon = Icons.Outlined.AccountBalanceWallet,
                            title = "余额与用量",
                            subtitle = "查看账户余额、账单明细与兑换记录",
                            onClick = onOpenWallet,
                            enabled = !signingOut,
                        )
                    }

                    if (selfServiceEnabled) {
                        HorizontalDivider(color = colors.divider, modifier = Modifier.padding(start = 46.dp))
                        SettingsNavRow(
                            icon = Icons.Outlined.Key,
                            title = "修改密码",
                            subtitle = "通过邮箱验证码重置登录密码",
                            onClick = onChangePassword,
                            enabled = !signingOut,
                        )
                    }
                }
            }

            item(key = "section-general") {
                SettingsSection(title = "外观与偏好") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Palette,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(20.dp),
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "外观",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Medium,
                                color = colors.ink,
                            )
                            Text(
                                text = themePreference.label,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        }
                        ThemePreferenceSwitcher(
                            current = themePreference,
                            onSelect = onSelectTheme,
                        )
                    }

                    HorizontalDivider(color = colors.divider, modifier = Modifier.padding(start = 46.dp))
                    SettingsNavRow(
                        icon = Icons.Outlined.Tune,
                        title = "个人偏好",
                        subtitle = "设置称呼方式、表达风格与回复语言",
                        onClick = onOpenPreferences,
                    )

                    HorizontalDivider(color = colors.divider, modifier = Modifier.padding(start = 46.dp))
                    SettingsNavRow(
                        icon = Icons.Outlined.MailOutline,
                        title = "邮箱管理",
                        subtitle = "授权个人邮箱（IMAP/SMTP）供邮箱管理技能读写与发信",
                        onClick = onOpenMailboxSettings,
                    )

                    HorizontalDivider(color = colors.divider, modifier = Modifier.padding(start = 46.dp))
                    SettingsNavRow(
                        icon = Icons.Outlined.Podcasts,
                        title = "IM 接入",
                        subtitle = "管理 QQ 机器人凭据与默认回复模型",
                        onClick = onOpenQqSettings,
                    )

                    HorizontalDivider(color = colors.divider, modifier = Modifier.padding(start = 46.dp))
                    SettingsNavRow(
                        icon = Icons.Outlined.Cable,
                        title = "MCP 连接",
                        subtitle = if (mcpAvailable) {
                            "配置 GitHub 模板与自定义 MCP 工具服务"
                        } else {
                            "管理外部 MCP 工具服务连接"
                        },
                        trailingLabel = if (mcpEnabledCount > 0) "$mcpEnabledCount 个已启用" else null,
                        onClick = onOpenMcpSettings,
                    )
                }
            }

            item(key = "section-about") {
                SettingsSection(title = "应用与版本") {
                    SettingsNavRow(
                        icon = Icons.Outlined.History,
                        title = "更新日志",
                        subtitle = "查看各版本的新增功能与问题修复记录",
                        trailingLabel = latestChangelogVersion?.let { "v$it" },
                        onClick = onOpenChangelog,
                    )

                    HorizontalDivider(color = colors.divider, modifier = Modifier.padding(start = 46.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = !checkingUpdate, onClick = onCheckUpdate)
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.SystemUpdate,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(20.dp),
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "检查更新",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.Medium,
                                color = colors.ink,
                            )
                            Text(
                                text = updateStatusLabel ?: "当前版本 v$currentVersionName (Build $currentVersionCode)",
                                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                color = if (!updateStatusLabel.isNullOrBlank()) colors.ink else colors.secondary,
                            )
                        }
                        if (checkingUpdate) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = colors.ink,
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Outlined.ChevronRight,
                                contentDescription = null,
                                tint = colors.secondary,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }

            item(key = "section-signout") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.panel)
                        .background(colors.rail)
                        .border(1.dp, colors.divider, PaShapeTokens.panel),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = !signingOut) { confirmSignOut = true }
                            .padding(horizontal = 14.dp, vertical = 13.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.Logout,
                            contentDescription = null,
                            tint = if (signingOut) colors.secondary else colors.danger,
                            modifier = Modifier.size(20.dp),
                        )
                        Text(
                            text = if (signingOut) "正在退出登录…" else "退出登录",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            color = if (signingOut) colors.secondary else colors.danger,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            item(key = "settings-bottom-spacer") { Spacer(modifier = Modifier.height(16.dp)) }
        }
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
fun ChangelogScreen(
    releases: List<AppChangelogRelease>,
    currentVersionName: String,
    currentVersionCode: Int,
    checkingUpdate: Boolean,
    updateStatusLabel: String? = null,
    onCheckUpdate: () -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val installedReleaseCode = remember(releases, currentVersionName, currentVersionCode) {
        AppChangelogParser.resolveInstalledReleaseCode(
            releases = releases,
            currentVersionName = currentVersionName,
            currentVersionCode = currentVersionCode,
        )
    }
    val defaultExpandedCode = remember(releases) { defaultExpandedReleaseCode(releases) }
    var expandedVersionCode by rememberSaveable(defaultExpandedCode) {
        mutableStateOf(defaultExpandedCode)
    }

    Column(modifier = modifier.fillMaxSize().background(colors.canvas)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = "返回设置",
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = "更新日志",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
        }
        HorizontalDivider(color = colors.divider)

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item(key = "changelog-current-card") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.panel)
                        .background(colors.rail)
                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = "PersonalAgent",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                        )
                        Text(
                            text = updateStatusLabel ?: "当前版本 v$currentVersionName (Build $currentVersionCode)",
                            style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                            color = if (!updateStatusLabel.isNullOrBlank()) colors.ink else colors.secondary,
                        )
                    }
                    PaSecondaryButton(
                        text = when {
                            checkingUpdate -> "检查中…"
                            !updateStatusLabel.isNullOrBlank() -> "查看更新"
                            else -> "检查更新"
                        },
                        onClick = onCheckUpdate,
                        enabled = !checkingUpdate,
                    )
                }
            }

            if (releases.isEmpty()) {
                item(key = "changelog-empty") {
                    Text(
                        text = "暂无更新日志。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.secondary,
                        modifier = Modifier.padding(vertical = 12.dp),
                    )
                }
            } else {
                items(releases, key = { "${it.versionCode}-${it.versionName}" }) { release ->
                    val isCurrent = installedReleaseCode != null && release.versionCode == installedReleaseCode
                    val isExpanded = expandedVersionCode == release.versionCode
                    ChangelogReleaseCard(
                        release = release,
                        isCurrent = isCurrent,
                        expanded = isExpanded,
                        onToggle = {
                            expandedVersionCode = toggleAccordionReleaseCode(
                                currentExpanded = expandedVersionCode,
                                clickedVersionCode = release.versionCode,
                            )
                        },
                    )
                }
            }

            item(key = "changelog-bottom-spacer") { Spacer(modifier = Modifier.height(16.dp)) }
        }
    }
}

internal fun defaultExpandedReleaseCode(releases: List<AppChangelogRelease>): Int? =
    releases.maxByOrNull { it.versionCode }?.versionCode

internal fun toggleAccordionReleaseCode(currentExpanded: Int?, clickedVersionCode: Int): Int? =
    if (currentExpanded == clickedVersionCode) null else clickedVersionCode

@Composable
private fun ChangelogReleaseCard(
    release: AppChangelogRelease,
    isCurrent: Boolean,
    expanded: Boolean,
    onToggle: () -> Unit,
) {
    val colors = PaTheme.colors
    val chevronRotation by animateFloatAsState(
        targetValue = if (expanded) 180f else 0f,
        label = "changelog-chevron",
    )
    val hasHeaderMeta = release.title.isNotBlank() || release.summary.isNotBlank()
    val hasBody = hasHeaderMeta || release.changes.isNotEmpty()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(
                width = 1.dp,
                color = if (isCurrent) colors.controlBorderStrong else colors.divider,
                shape = PaShapeTokens.panel,
            ),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .semantics { stateDescription = if (expanded) "已展开" else "已收起" }
                .clickable(
                    role = Role.Button,
                    onClickLabel = if (expanded) "收起 v${release.versionName}" else "展开 v${release.versionName}",
                    onClick = onToggle,
                )
                .padding(horizontal = 14.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "v${release.versionName}",
                style = MaterialTheme.typography.titleMedium.copy(fontFeatureSettings = "tnum"),
                color = colors.ink,
                maxLines = 1,
                softWrap = false,
            )
            if (isCurrent) {
                Box(
                    modifier = Modifier
                        .clip(PaShapeTokens.pill)
                        .background(colors.successSurface)
                        .border(1.dp, colors.success.copy(alpha = 0.25f), PaShapeTokens.pill)
                        .padding(horizontal = 8.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = "当前版本",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.success,
                        maxLines = 1,
                        softWrap = false,
                    )
                }
            }
            Spacer(modifier = Modifier.weight(1f))
            Text(
                text = "${release.date} · #${release.versionCode}",
                style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"),
                color = colors.secondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Icon(
                imageVector = Icons.Outlined.ExpandMore,
                contentDescription = null,
                tint = colors.secondary,
                modifier = Modifier
                    .size(18.dp)
                    .graphicsLayer { rotationZ = chevronRotation },
            )
        }

        if (hasBody) {
            AnimatedVisibility(
                visible = expanded,
                enter = expandVertically() + fadeIn(),
                exit = shrinkVertically() + fadeOut(),
            ) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    HorizontalDivider(color = colors.divider)
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (release.title.isNotBlank()) {
                            Text(
                                text = release.title,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.ink,
                            )
                        }
                        if (release.summary.isNotBlank()) {
                            Text(
                                text = release.summary,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.secondary,
                            )
                        }

                        if (release.changes.isNotEmpty()) {
                            if (hasHeaderMeta) {
                                HorizontalDivider(color = colors.divider)
                            }
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                release.changes.forEach { item ->
                                    val (badgeLabel, badgeBg, badgeFg) = when (item.type) {
                                        "added" -> Triple("新增", colors.successSurface, colors.success)
                                        "fixed" -> Triple("修复", colors.warningSurface, colors.warning)
                                        else -> Triple("优化", colors.accentSoft, colors.ink)
                                    }
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.Top,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .padding(top = 2.dp)
                                                .clip(PaShapeTokens.xs)
                                                .background(badgeBg)
                                                .padding(horizontal = 6.dp, vertical = 1.dp),
                                        ) {
                                            Text(
                                                text = badgeLabel,
                                                style = MaterialTheme.typography.labelMedium,
                                                color = badgeFg,
                                            )
                                        }
                                        Text(
                                            text = item.text,
                                            style = MaterialTheme.typography.bodyMedium,
                                            color = colors.ink,
                                            modifier = Modifier.weight(1f),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsSection(
    title: String,
    content: @Composable () -> Unit,
) {
    val colors = PaTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = title,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold,
            color = colors.secondary,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PaShapeTokens.panel)
                .background(colors.rail)
                .border(1.dp, colors.divider, PaShapeTokens.panel),
        ) {
            content()
        }
    }
}

@Composable
private fun SettingsNavRow(
    icon: ImageVector,
    title: String,
    subtitle: String? = null,
    trailingLabel: String? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.secondary,
            modifier = Modifier.size(20.dp),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = if (enabled) colors.ink else colors.secondary,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
        }
        if (!trailingLabel.isNullOrBlank()) {
            Text(
                text = trailingLabel,
                style = MaterialTheme.typography.labelMedium.copy(fontFeatureSettings = "tnum"),
                color = colors.secondary,
            )
        }
        Icon(
            imageVector = Icons.Outlined.ChevronRight,
            contentDescription = null,
            tint = colors.secondary,
            modifier = Modifier.size(18.dp),
        )
    }
}
