package com.personalagent.core.designsystem.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme

/**
 * Matches frontend/user/src/Brand.tsx speech-bubble + two-eyes linear mark.
 */
@Composable
fun BrandMark(
    modifier: Modifier = Modifier,
    size: Dp = 32.dp,
) {
    val colors = PaTheme.colors
    Box(
        modifier = modifier
            .size(size)
            .clip(PaShapeTokens.control)
            .background(colors.accent),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(modifier = Modifier.size(size * 0.56f)) {
            val sx = this.size.width / 24f
            val sy = this.size.height / 24f
            val strokePx = 2f * sx
            val path = Path().apply {
                // M 12 3 A 6 6 0 0 1 18 9 V 10.5 A 4.5 4.5 0 0 1 13.5 15 H 10 L 6 18.5 V 9 A 6 6 0 0 1 12 3 Z
                moveTo(12f * sx, 3f * sy)
                arcTo(
                    rect = Rect(6f * sx, 3f * sy, 18f * sx, 15f * sy),
                    startAngleDegrees = -90f,
                    sweepAngleDegrees = 90f,
                    forceMoveTo = false,
                )
                lineTo(18f * sx, 10.5f * sy)
                arcTo(
                    rect = Rect(9f * sx, 6f * sy, 18f * sx, 15f * sy),
                    startAngleDegrees = 0f,
                    sweepAngleDegrees = 90f,
                    forceMoveTo = false,
                )
                lineTo(10f * sx, 15f * sy)
                lineTo(6f * sx, 18.5f * sy)
                lineTo(6f * sx, 9f * sy)
                arcTo(
                    rect = Rect(6f * sx, 3f * sy, 18f * sx, 15f * sy),
                    startAngleDegrees = 180f,
                    sweepAngleDegrees = 90f,
                    forceMoveTo = false,
                )
                close()
            }
            drawPath(
                path = path,
                color = colors.onAccent,
                style = Stroke(width = strokePx, cap = StrokeCap.Round, join = StrokeJoin.Round),
            )
            drawCircle(
                color = colors.onAccent,
                radius = 1.1f * sx,
                center = Offset(10.5f * sx, 9.5f * sy),
            )
            drawCircle(
                color = colors.onAccent,
                radius = 1.1f * sx,
                center = Offset(14.5f * sx, 9.5f * sy),
            )
        }
    }
}

@Composable
fun BrandHeader(
    modifier: Modifier = Modifier,
    markSize: Dp = 30.dp,
) {
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        BrandMark(size = markSize)
        Text(
            text = "Personal Agent",
            color = PaTheme.colors.ink,
            fontSize = 16.sp,
            fontWeight = FontWeight.SemiBold,
            letterSpacing = (-0.2).sp,
        )
    }
}
