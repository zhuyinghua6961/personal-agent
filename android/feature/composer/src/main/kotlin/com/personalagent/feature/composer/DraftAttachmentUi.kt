package com.personalagent.feature.composer

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.ui.FileTypeBadge
import com.personalagent.core.ui.filePresentation
import com.personalagent.core.ui.fileSizeLabel

const val MAX_DRAFT_ATTACHMENTS = 24

data class DraftAttachmentItem(
    val key: String,
    val uriString: String,
    val name: String,
    val sizeBytes: Long,
    val mimeType: String?,
    val remoteId: String? = null,
    val uploading: Boolean = false,
    val error: String? = null,
) {
    val isReady: Boolean get() = !remoteId.isNullOrBlank() && !uploading && error == null
}

@Composable
fun DraftAttachmentStrip(
    items: List<DraftAttachmentItem>,
    disabled: Boolean,
    onRetry: (String) -> Unit,
    onRemove: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        items.forEach { item ->
            val presentation = filePresentation(item.name)
            Row(
                modifier = Modifier
                    .widthIn(min = 160.dp, max = 250.dp)
                    .clip(PaShapeTokens.panel)
                    .background(if (item.error != null) colors.dangerSurface else colors.rail)
                    .border(
                        width = 1.dp,
                        color = if (item.error != null) colors.danger.copy(alpha = 0.4f) else colors.divider,
                        shape = PaShapeTokens.panel,
                    )
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FileTypeBadge(presentation = presentation)
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(1.dp),
                ) {
                    Text(
                        text = item.name,
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Medium,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    when {
                        item.error != null -> Text(
                            text = item.error,
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.danger,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        item.uploading -> Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(10.dp),
                                strokeWidth = 1.5.dp,
                                color = colors.secondary,
                            )
                            Text(
                                text = "${fileSizeLabel(item.sizeBytes)} · 上传中…",
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.secondary,
                                maxLines = 1,
                            )
                        }
                        else -> Text(
                            text = "${fileSizeLabel(item.sizeBytes)} · 待发送",
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.secondary,
                            maxLines = 1,
                        )
                    }
                }
                if (item.error != null) {
                    Icon(
                        imageVector = Icons.Outlined.Refresh,
                        contentDescription = "重试上传 ${item.name}",
                        tint = colors.ink,
                        modifier = Modifier
                            .size(18.dp)
                            .clip(CircleShape)
                            .clickable(enabled = !disabled) { onRetry(item.key) },
                    )
                }
                Icon(
                    imageVector = Icons.Outlined.Close,
                    contentDescription = "移除 ${item.name}",
                    tint = colors.secondary,
                    modifier = Modifier
                        .size(17.dp)
                        .clip(CircleShape)
                        .clickable(enabled = !disabled) { onRemove(item.key) },
                )
            }
        }
    }
}
