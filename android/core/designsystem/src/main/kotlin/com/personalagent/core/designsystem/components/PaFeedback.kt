package com.personalagent.core.designsystem.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme

@Composable
fun PaSnackbarHost(
    hostState: SnackbarHostState,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    SnackbarHost(hostState = hostState, modifier = modifier) { data ->
        Snackbar(
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            shape = PaShapeTokens.panel,
            containerColor = colors.ink,
            contentColor = colors.canvas,
            actionColor = colors.canvas,
            snackbarData = data,
        )
    }
}

@Composable
fun PaConfirmDialog(
    title: String,
    message: String,
    confirmLabel: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    cancelLabel: String = "取消",
    danger: Boolean = false,
    busy: Boolean = false,
) {
    val colors = PaTheme.colors
    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        shape = PaShapeTokens.dialog,
        containerColor = colors.surface,
        titleContentColor = colors.ink,
        textContentColor = colors.secondary,
        title = {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (danger) {
                    Icon(
                        imageVector = Icons.Outlined.WarningAmber,
                        contentDescription = null,
                        tint = colors.danger,
                        modifier = Modifier.size(20.dp),
                    )
                }
                Text(text = title, style = MaterialTheme.typography.titleMedium)
            }
        },
        text = {
            Text(text = message, style = MaterialTheme.typography.bodyMedium)
        },
        dismissButton = {
            PaSecondaryButton(
                text = cancelLabel,
                onClick = onDismiss,
                enabled = !busy,
            )
        },
        confirmButton = {
            if (danger) {
                Button(
                    onClick = onConfirm,
                    enabled = !busy,
                    shape = PaShapeTokens.control,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.danger,
                        contentColor = Color.White,
                    ),
                ) {
                    Text(text = confirmLabel, style = MaterialTheme.typography.labelLarge)
                }
            } else {
                PaPrimaryButton(
                    text = confirmLabel,
                    onClick = onConfirm,
                    enabled = !busy,
                    loading = busy,
                )
            }
        },
    )
}
