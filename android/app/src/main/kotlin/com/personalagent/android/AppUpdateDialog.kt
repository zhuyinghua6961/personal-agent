package com.personalagent.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme

@Composable
internal fun AppUpdateDialog(
    versionName: String,
    notes: String,
    onDismiss: () -> Unit,
    onDownload: () -> Boolean,
) {
    var openFailed by rememberSaveable(versionName) { mutableStateOf(false) }
    val colors = PaTheme.colors
    AlertDialog(
        onDismissRequest = onDismiss,
        shape = PaShapeTokens.dialog,
        containerColor = colors.surface,
        titleContentColor = colors.ink,
        textContentColor = colors.secondary,
        title = {
            Text(stringResource(R.string.app_update_title, versionName), style = MaterialTheme.typography.titleMedium)
        },
        text = {
            Column(
                modifier = Modifier.heightIn(max = 240.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(stringResource(R.string.app_update_current_version, BuildConfig.VERSION_NAME))
                if (notes.isNotBlank()) Text(notes, color = colors.ink)
                if (openFailed) Text(stringResource(R.string.app_update_open_failed), color = colors.danger)
            }
        },
        dismissButton = {
            PaSecondaryButton(text = stringResource(R.string.app_update_later), onClick = onDismiss)
        },
        confirmButton = {
            PaPrimaryButton(
                text = stringResource(R.string.app_update_download),
                onClick = {
                    if (onDownload()) onDismiss() else openFailed = true
                },
            )
        },
    )
}
