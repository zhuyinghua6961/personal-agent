package com.personalagent.feature.auth

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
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
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.SelfServicePurpose

@Composable
fun AccountSelfServiceScreen(
    purpose: SelfServicePurpose,
    onBack: () -> Unit,
    onFinished: (String) -> Unit,
    viewModel: AccountSelfServiceViewModel = hiltViewModel(),
) {
    LaunchedEffect(purpose) {
        viewModel.initialize(purpose)
    }

    val state by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = PaTheme.colors

    LaunchedEffect(state.finishedMessage) {
        val message = state.finishedMessage ?: return@LaunchedEffect
        viewModel.consumeFinishedMessage()
        onFinished(message)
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
                .padding(horizontal = 20.dp, vertical = 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 420.dp)
                    .clip(PaShapeTokens.panel)
                    .background(colors.surface)
                    .border(1.dp, colors.divider, PaShapeTokens.panel)
                    .padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(15.dp),
            ) {
                BrandHeader()

                Text(
                    text = purpose.title,
                    style = MaterialTheme.typography.headlineLarge,
                    color = colors.ink,
                )

                if (state.isRegister) {
                    PaTextField(
                        label = "用户名",
                        value = state.username,
                        onValueChange = viewModel::onUsernameChange,
                        supportingText = "3–64 位字母、数字、点、下划线或连字符",
                        enabled = !state.busy,
                        keyboardOptions = KeyboardOptions(
                            imeAction = ImeAction.Next,
                            autoCorrectEnabled = false,
                        ),
                    )
                }

                PaTextField(
                    label = if (state.isChange) "已验证邮箱" else "邮箱",
                    value = state.email,
                    onValueChange = viewModel::onEmailChange,
                    placeholder = if (state.loadingEmail) "正在读取…" else "name@example.com",
                    readOnly = state.isChange,
                    enabled = !state.busy && !state.loadingEmail,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Email,
                        imeAction = ImeAction.Next,
                        autoCorrectEnabled = false,
                    ),
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.Bottom,
                ) {
                    PaTextField(
                        label = "邮箱验证码",
                        value = state.code,
                        onValueChange = viewModel::onCodeChange,
                        placeholder = "6 位数字",
                        enabled = !state.busy,
                        modifier = Modifier.weight(1f),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Number,
                            imeAction = ImeAction.Next,
                        ),
                    )

                    val sendLabel = when {
                        state.action == AccountAction.SEND -> "正在发送…"
                        state.remainingSeconds > 0 -> "重新发送（${state.remainingSeconds}秒）"
                        state.sent -> "重新发送"
                        else -> "发送验证码"
                    }
                    PaSecondaryButton(
                        text = sendLabel,
                        onClick = viewModel::sendCode,
                        enabled = state.canSendCode,
                        modifier = Modifier.height(48.dp),
                    )
                }

                PaPasswordField(
                    label = if (state.isRegister) "密码" else "新密码",
                    value = state.password,
                    onValueChange = viewModel::onPasswordChange,
                    supportingText = "密码长度为 12–128 个字符。",
                    enabled = !state.busy,
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = if (state.isRegister) ImeAction.Next else ImeAction.Done,
                    ),
                )

                if (state.isRegister) {
                    PaPasswordField(
                        label = "确认密码",
                        value = state.confirmation,
                        onValueChange = viewModel::onConfirmationChange,
                        errorText = if (state.showMismatchError) "两次输入的密码不一致" else null,
                        enabled = !state.busy,
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Password,
                            imeAction = ImeAction.Done,
                        ),
                    )
                }

                if (state.notice.isNotBlank()) {
                    PaBanner(text = state.notice, tone = BannerTone.Notice)
                }
                if (state.error.isNotBlank()) {
                    PaBanner(text = state.error, tone = BannerTone.Error)
                }

                PaPrimaryButton(
                    text = when {
                        state.action == AccountAction.SAVE -> "正在提交…"
                        state.isRegister -> "注册账号"
                        else -> "更新密码"
                    },
                    onClick = viewModel::submit,
                    enabled = state.canSubmit && !state.passwordMismatch,
                    loading = state.action == AccountAction.SAVE,
                    modifier = Modifier.fillMaxWidth(),
                )

                TextButton(
                    onClick = onBack,
                    enabled = !state.busy,
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                        contentDescription = null,
                        tint = colors.ink,
                        modifier = Modifier.size(16.dp),
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = if (state.isChange) "返回对话" else "返回登录",
                        color = colors.ink,
                    )
                }
            }
        }
    }
}
