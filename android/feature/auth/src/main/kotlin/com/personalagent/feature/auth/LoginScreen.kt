package com.personalagent.feature.auth

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.hilt.navigation.compose.hiltViewModel
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.BrandHeader
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPasswordField
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.components.ThemePreferenceSwitcher
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ThemePreference

@Composable
fun LoginScreen(
    themePreference: ThemePreference,
    onSelectTheme: (ThemePreference) -> Unit,
    sessionNotice: String?,
    sessionError: String?,
    onNavigateRegister: () -> Unit,
    onNavigateForgotPassword: () -> Unit,
    onOpenAdminInBrowser: (String) -> Unit,
    viewModel: LoginViewModel = hiltViewModel(),
) {
    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = PaTheme.colors
    val captchaBitmap = remember(state.challenge?.image) {
        state.challenge?.image?.let(::decodeDataUriImageBitmap)
    }

    Surface(
        modifier = Modifier.fillMaxSize(),
        color = colors.canvas,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 420.dp),
                horizontalArrangement = Arrangement.End,
            ) {
                ThemePreferenceSwitcher(
                    current = themePreference,
                    onSelect = onSelectTheme,
                )
            }

            Spacer(modifier = Modifier.height(20.dp))

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 420.dp)
                    .clip(PaShapeTokens.panel)
                    .background(colors.surface)
                    .border(1.dp, colors.divider, PaShapeTokens.panel)
                    .padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                BrandHeader()

                Text(
                    text = "登录",
                    style = MaterialTheme.typography.headlineLarge,
                    color = colors.ink,
                )

                val displayError = state.error.ifBlank { sessionError.orEmpty() }
                if (displayError.isNotBlank()) {
                    PaBanner(text = displayError, tone = BannerTone.Error)
                }
                if (!sessionNotice.isNullOrBlank() && displayError.isBlank()) {
                    PaBanner(text = sessionNotice, tone = BannerTone.Notice)
                }

                PaTextField(
                    label = "用户名",
                    value = state.username,
                    onValueChange = viewModel::onUsernameChange,
                    enabled = !state.busy,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Email,
                        imeAction = ImeAction.Next,
                        autoCorrectEnabled = false,
                    ),
                )

                PaPasswordField(
                    label = "密码",
                    value = state.password,
                    onValueChange = viewModel::onPasswordChange,
                    enabled = !state.busy,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Next,
                    ),
                )

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = "数字验证码",
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.ink,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        PaTextField(
                            label = "",
                            value = state.captchaCode,
                            onValueChange = viewModel::onCaptchaCodeChange,
                            placeholder = "6 位数字",
                            enabled = !state.busy,
                            modifier = Modifier.weight(1f),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Number,
                                imeAction = ImeAction.Done,
                            ),
                            keyboardActions = KeyboardActions(
                                onDone = { if (state.canSubmit) viewModel.submit() },
                            ),
                        )

                        Surface(
                            modifier = Modifier
                                .height(48.dp)
                                .clip(PaShapeTokens.control)
                                .clickable(
                                    enabled = !state.busy,
                                    role = Role.Button,
                                    onClickLabel = "刷新数字验证码",
                                    onClick = { viewModel.refreshChallenge(clearError = true) },
                                ),
                            shape = PaShapeTokens.control,
                            color = colors.rail,
                            border = BorderStroke(1.dp, colors.controlBorder),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .width(126.dp)
                                        .height(36.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (captchaBitmap != null) {
                                        Image(
                                            bitmap = captchaBitmap,
                                            contentDescription = "六位数字验证码",
                                            modifier = Modifier.fillMaxSize(),
                                            contentScale = ContentScale.Fit,
                                        )
                                    } else {
                                        Text(
                                            text = if (state.phase == LoginPhase.CHALLENGE) "加载中…" else "刷新验证码",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.secondary,
                                        )
                                    }
                                }
                                Icon(
                                    imageVector = Icons.Outlined.Refresh,
                                    contentDescription = "刷新验证码",
                                    tint = colors.secondary,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }
                }

                PaPrimaryButton(
                    text = if (state.phase == LoginPhase.LOGIN) "正在登录…" else "登录",
                    onClick = viewModel::submit,
                    enabled = state.canSubmit,
                    loading = state.phase == LoginPhase.LOGIN,
                    modifier = Modifier.fillMaxWidth(),
                )

                if (state.selfServiceEnabled) {
                    HorizontalDivider(color = colors.divider)
                    val navEnabled = state.phase != LoginPhase.LOGIN
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        TextButton(onClick = onNavigateRegister, enabled = navEnabled) {
                            Text(
                                text = "注册账号",
                                color = if (navEnabled) colors.ink else colors.secondary.copy(alpha = 0.45f),
                            )
                        }
                        TextButton(onClick = onNavigateForgotPassword, enabled = navEnabled) {
                            Text(
                                text = "忘记密码",
                                color = if (navEnabled) colors.ink else colors.secondary.copy(alpha = 0.45f),
                            )
                        }
                    }
                }
            }
        }
    }

    val adminUrl = state.adminRedirectUrl
    if (adminUrl != null) {
        AlertDialog(
            onDismissRequest = viewModel::dismissAdminRedirect,
            shape = PaShapeTokens.dialog,
            containerColor = colors.surface,
            titleContentColor = colors.ink,
            textContentColor = colors.secondary,
            title = {
                Text(text = "管理员账号请使用网页管理后台", style = MaterialTheme.typography.titleMedium)
            },
            text = {
                Text(
                    text = "当前账号属于运营或所有者角色。Android 客户端首版面向个人对话工作区，管理员配置请通过浏览器进入管理后台。",
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            dismissButton = {
                PaSecondaryButton(
                    text = "取消",
                    onClick = viewModel::dismissAdminRedirect,
                )
            },
            confirmButton = {
                PaPrimaryButton(
                    text = "打开管理后台",
                    onClick = {
                        viewModel.dismissAdminRedirect()
                        onOpenAdminInBrowser(adminUrl)
                    },
                )
            },
            icon = {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                    contentDescription = null,
                    tint = colors.ink,
                    modifier = Modifier.size(22.dp),
                )
            },
        )
    }
}
