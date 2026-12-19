package com.personalagent.android

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.android.update.AppUpdateManager
import com.personalagent.android.update.AppUpdatePhase
import com.personalagent.android.update.AppUpdateState
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme

@Composable
internal fun AppUpdateDialog(
    state: AppUpdateState,
    onDismiss: () -> Unit,
    onStartOrResume: () -> Unit,
    onPause: () -> Unit,
    onCancel: () -> Unit,
    onRunInBackground: () -> Unit,
    onInstall: () -> Unit,
    onOpenPermissionSettings: () -> Unit,
    onDownloadInBrowser: () -> Boolean,
) {
    val versionName = state.release.versionName.orEmpty()
    val notes = state.release.notes.orEmpty()
    val sha256 = state.release.sha256?.takeIf { it.isNotBlank() }
    var browserFailed by rememberSaveable(versionName) { mutableStateOf(false) }
    val colors = PaTheme.colors

    val showProgress = state.phase in setOf(
        AppUpdatePhase.DOWNLOADING,
        AppUpdatePhase.PAUSED,
        AppUpdatePhase.VERIFYING,
    ) || (state.phase == AppUpdatePhase.FAILED && state.downloadedBytes > 0L)

    val progressText = buildString {
        val pct = state.progressPercent
        val downloaded = AppUpdateManager.formatByteSize(state.downloadedBytes)
        val total = state.totalBytes?.takeIf { it > 0L }?.let(AppUpdateManager::formatByteSize)
        when (state.phase) {
            AppUpdatePhase.VERIFYING -> append("正在校验安装包…")
            AppUpdatePhase.PAUSED -> {
                append("已暂停")
                if (pct != null) append(" · $pct%")
                append("（$downloaded")
                if (total != null) append(" / $total")
                append("）")
            }
            AppUpdatePhase.DOWNLOADING -> {
                if (pct != null) append("$pct% · ")
                append(downloaded)
                if (total != null) append(" / $total")
            }
            AppUpdatePhase.FAILED -> {
                if (state.downloadedBytes > 0L) {
                    append("已保留 $downloaded")
                    if (total != null) append(" / $total")
                }
            }
            else -> Unit
        }
    }

    AlertDialog(
        onDismissRequest = {
            if (state.phase == AppUpdatePhase.DOWNLOADING || state.phase == AppUpdatePhase.VERIFYING) {
                onRunInBackground()
            } else {
                onDismiss()
            }
        },
        shape = PaShapeTokens.dialog,
        containerColor = colors.surface,
        titleContentColor = colors.ink,
        textContentColor = colors.secondary,
        title = {
            Text(
                text = when (state.phase) {
                    AppUpdatePhase.READY_TO_INSTALL -> "新版本 v$versionName 已就绪"
                    AppUpdatePhase.PERMISSION_REQUIRED -> "需要安装权限"
                    AppUpdatePhase.DOWNLOADING -> "正在下载 v$versionName"
                    AppUpdatePhase.VERIFYING -> "正在校验 v$versionName"
                    AppUpdatePhase.PAUSED -> "已暂停下载 v$versionName"
                    else -> stringResource(R.string.app_update_title, versionName)
                },
                style = MaterialTheme.typography.titleMedium,
            )
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 280.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(stringResource(R.string.app_update_current_version, BuildConfig.VERSION_NAME))
                if (notes.isNotBlank()) {
                    Text(notes, color = colors.ink, style = MaterialTheme.typography.bodyMedium)
                }

                if (showProgress) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val fraction = state.progressFraction
                        if (state.phase == AppUpdatePhase.VERIFYING || (state.phase == AppUpdatePhase.DOWNLOADING && fraction == null)) {
                            LinearProgressIndicator(
                                modifier = Modifier.fillMaxWidth(),
                                color = colors.ink,
                                trackColor = colors.divider,
                            )
                        } else {
                            LinearProgressIndicator(
                                progress = { fraction ?: 0f },
                                modifier = Modifier.fillMaxWidth(),
                                color = if (state.phase == AppUpdatePhase.PAUSED) colors.secondary else colors.ink,
                                trackColor = colors.divider,
                            )
                        }
                        if (progressText.isNotEmpty()) {
                            Text(
                                text = progressText,
                                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                color = colors.ink,
                            )
                        }
                    }
                }

                when (state.phase) {
                    AppUpdatePhase.READY_TO_INSTALL -> {
                        val sizeLabel = state.totalBytes?.takeIf { it > 0L }?.let(AppUpdateManager::formatByteSize)
                        Text(
                            text = buildString {
                                append("安装包已下载完成")
                                if (sha256 != null) append("并通过 SHA-256 校验")
                                else append("并通过本地校验")
                                if (sizeLabel != null) append("（$sizeLabel）")
                                append("。")
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.success,
                        )
                    }
                    AppUpdatePhase.PERMISSION_REQUIRED -> {
                        Text(
                            text = "请在系统设置中开启「允许来自此来源的应用」以完成覆盖安装；开启后返回 App 将自动继续安装。",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                        )
                    }
                    AppUpdatePhase.FAILED -> {
                        if (!state.errorMessage.isNullOrBlank()) {
                            Text(
                                text = state.errorMessage,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.danger,
                            )
                        }
                    }
                    else -> Unit
                }

                if (sha256 != null && state.phase == AppUpdatePhase.IDLE) {
                    Text(
                        text = "SHA-256：${sha256.take(12)}…${sha256.takeLast(8)}",
                        style = MaterialTheme.typography.labelSmall.copy(
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                        ),
                        color = colors.secondary,
                    )
                }

                if (browserFailed) {
                    Text(stringResource(R.string.app_update_open_failed), color = colors.danger, style = MaterialTheme.typography.bodySmall)
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (state.phase == AppUpdatePhase.DOWNLOADING) {
                        Text(
                            text = "取消下载",
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.secondary,
                            modifier = Modifier
                                .clip(PaShapeTokens.xs)
                                .clickable(onClick = onCancel)
                                .padding(vertical = 2.dp),
                        )
                    }
                    if (state.phase != AppUpdatePhase.VERIFYING) {
                        Text(
                            text = "在浏览器中下载",
                            style = MaterialTheme.typography.labelMedium.copy(
                                textDecoration = TextDecoration.Underline,
                                fontWeight = FontWeight.Normal,
                            ),
                            color = colors.secondary,
                            modifier = Modifier
                                .clip(PaShapeTokens.xs)
                                .clickable {
                                    if (!onDownloadInBrowser()) browserFailed = true
                                }
                                .padding(vertical = 2.dp),
                        )
                    }
                }
            }
        },
        dismissButton = {
            when (state.phase) {
                AppUpdatePhase.DOWNLOADING -> PaSecondaryButton(text = "暂停", onClick = onPause)
                AppUpdatePhase.VERIFYING -> PaSecondaryButton(text = "后台等待", onClick = onRunInBackground)
                AppUpdatePhase.PAUSED -> PaSecondaryButton(text = "取消", onClick = onCancel)
                AppUpdatePhase.FAILED -> PaSecondaryButton(text = "取消", onClick = onCancel)
                else -> PaSecondaryButton(text = stringResource(R.string.app_update_later), onClick = onDismiss)
            }
        },
        confirmButton = {
            when (state.phase) {
                AppUpdatePhase.IDLE -> PaPrimaryButton(
                    text = stringResource(R.string.app_update_download),
                    onClick = onStartOrResume,
                )
                AppUpdatePhase.DOWNLOADING -> PaPrimaryButton(
                    text = "后台下载",
                    onClick = onRunInBackground,
                )
                AppUpdatePhase.PAUSED -> PaPrimaryButton(
                    text = "继续下载",
                    onClick = onStartOrResume,
                )
                AppUpdatePhase.VERIFYING -> PaPrimaryButton(
                    text = "校验中…",
                    onClick = {},
                    enabled = false,
                    loading = true,
                )
                AppUpdatePhase.READY_TO_INSTALL -> PaPrimaryButton(
                    text = "立即安装",
                    onClick = onInstall,
                )
                AppUpdatePhase.PERMISSION_REQUIRED -> PaPrimaryButton(
                    text = "去设置授权",
                    onClick = onOpenPermissionSettings,
                )
                AppUpdatePhase.FAILED -> PaPrimaryButton(
                    text = if (state.canResume) "继续下载" else "重试下载",
                    onClick = onStartOrResume,
                )
            }
        },
    )
}
