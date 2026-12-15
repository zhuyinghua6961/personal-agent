package com.personalagent.android

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.BrandHeader
import com.personalagent.core.designsystem.components.ConnectionDot
import com.personalagent.core.designsystem.components.PaConfirmDialog
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.ThemePreferenceSwitcher
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ThemePreference

/**
 * Authenticated Phase 2 shell verifying session token lifecycle, 3-state theme switching,
 * password change, and logout. Replaced by full chat + drawer workspace in Phase 3.
 */
@Composable
fun WorkspaceShellPlaceholder(
    accountId: String,
    serverOrigin: String,
    selfServiceEnabled: Boolean,
    themePreference: ThemePreference,
    signingOut: Boolean,
    onSelectTheme: (ThemePreference) -> Unit,
    onChangePassword: () -> Unit,
    onSignOut: () -> Unit,
) {
    val colors = PaTheme.colors
    var confirmLogout by remember { mutableStateOf(false) }

    Surface(
        modifier = Modifier.fillMaxSize(),
        color = colors.canvas,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(56.dp)
                    .padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                BrandHeader(markSize = 26.dp)
                ConnectionDot(label = "已登录", connected = true)
            }
            HorizontalDivider(color = colors.divider)

            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .widthIn(max = 460.dp)
                        .clip(PaShapeTokens.panel)
                        .background(colors.surface)
                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                        .padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Text(
                        text = "登录认证闭环已就绪",
                        style = MaterialTheme.typography.headlineSmall,
                        color = colors.ink,
                    )
                    Text(
                        text = "当前已完成原生 Android 鉴权底座、三态外观主题与 Token 自动刷新。下一步（Phase 3）将在此接入实时 SSE 会话列表与流式对话工作区。",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.secondary,
                    )

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.control)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.control)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = "后端地址：$serverOrigin",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                        )
                        Text(
                            text = "账号 ID：$accountId",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.secondary,
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = "外观主题",
                            style = MaterialTheme.typography.bodyMedium,
                            color = colors.ink,
                        )
                        ThemePreferenceSwitcher(
                            current = themePreference,
                            onSelect = onSelectTheme,
                        )
                    }

                    Spacer(modifier = Modifier.height(4.dp))

                    if (selfServiceEnabled) {
                        PaSecondaryButton(
                            text = "修改密码",
                            onClick = onChangePassword,
                            enabled = !signingOut,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }

                    PaPrimaryButton(
                        text = if (signingOut) "正在退出…" else "退出登录",
                        onClick = { confirmLogout = true },
                        enabled = !signingOut,
                        loading = signingOut,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }
    }

    if (confirmLogout) {
        PaConfirmDialog(
            title = "退出登录",
            message = "退出后将吊销当前设备的移动会话令牌，下次需要重新登录。",
            confirmLabel = "确认退出",
            danger = true,
            busy = signingOut,
            onDismiss = { confirmLogout = false },
            onConfirm = {
                confirmLogout = false
                onSignOut()
            },
        )
    }
}
