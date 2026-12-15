package com.personalagent.core.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.AudioFile
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.FolderZip
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material.icons.outlined.Slideshow
import androidx.compose.material.icons.outlined.TableChart
import androidx.compose.material.icons.outlined.VideoFile
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import java.util.Locale

enum class FileTone { PDF, DOCUMENT, SPREADSHEET, PRESENTATION, NEUTRAL }

data class FilePresentation(
    val label: String,
    val icon: ImageVector,
    val tone: FileTone,
)

fun filePresentation(name: String, format: String? = null): FilePresentation {
    val ext = name.substringAfterLast('.', "").lowercase(Locale.ROOT)
    val key = format?.takeIf { it.isNotBlank() }?.lowercase(Locale.ROOT) ?: ext
    return when (key) {
        "pdf" -> FilePresentation("PDF", Icons.Outlined.PictureAsPdf, FileTone.PDF)
        "doc", "docx" -> FilePresentation("Word", Icons.Outlined.Description, FileTone.DOCUMENT)
        "xls", "xlsx" -> FilePresentation("Excel", Icons.Outlined.TableChart, FileTone.SPREADSHEET)
        "csv" -> FilePresentation("CSV", Icons.Outlined.TableChart, FileTone.SPREADSHEET)
        "ppt", "pptx" -> FilePresentation("PowerPoint", Icons.Outlined.Slideshow, FileTone.PRESENTATION)
        "md", "markdown" -> FilePresentation("Markdown", Icons.Outlined.Description, FileTone.DOCUMENT)
        "txt" -> FilePresentation("文本", Icons.Outlined.Description, FileTone.NEUTRAL)
        "png", "jpeg", "jpg", "gif", "webp", "svg" -> FilePresentation("图片", Icons.Outlined.Image, FileTone.DOCUMENT)
        "mp3", "wav" -> FilePresentation("音频", Icons.Outlined.AudioFile, FileTone.NEUTRAL)
        "mp4", "webm" -> FilePresentation("视频", Icons.Outlined.VideoFile, FileTone.NEUTRAL)
        "zip", "gz", "7z" -> FilePresentation("压缩包", Icons.Outlined.FolderZip, FileTone.NEUTRAL)
        else -> FilePresentation("文件", Icons.AutoMirrored.Outlined.InsertDriveFile, FileTone.NEUTRAL)
    }
}

fun fileSizeLabel(bytes: Long): String = when {
    bytes < 1024L -> "$bytes B"
    bytes < 1024L * 1024L -> "${bytes / 1024L} KB"
    else -> String.format(Locale.US, "%.1f MB", bytes.toDouble() / (1024.0 * 1024.0))
}

@Composable
fun FileTypeBadge(
    presentation: FilePresentation,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val (bg, fg) = when (presentation.tone) {
        FileTone.PDF -> colors.dangerSurface to colors.danger
        FileTone.SPREADSHEET -> colors.successSurface to colors.success
        FileTone.PRESENTATION -> colors.warningSurface to colors.warning
        FileTone.DOCUMENT -> colors.accentSoft to colors.ink
        FileTone.NEUTRAL -> colors.rail to colors.secondary
    }
    Box(
        modifier = modifier
            .size(34.dp)
            .clip(PaShapeTokens.xs)
            .background(bg),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = presentation.icon,
            contentDescription = presentation.label,
            tint = fg,
            modifier = Modifier.size(18.dp),
        )
    }
}
