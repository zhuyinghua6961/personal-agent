package com.personalagent.core.designsystem.theme

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.model.ThemePreference

@Immutable
data class PaColors(
    val isDark: Boolean,
    val accent: Color,
    val onAccent: Color,
    val accentSoft: Color,
    val ink: Color,
    val secondary: Color,
    val canvas: Color,
    val rail: Color,
    val surface: Color,
    val surfaceElevated: Color,
    val divider: Color,
    val controlBorder: Color,
    val controlBorderStrong: Color,
    val success: Color,
    val successSurface: Color,
    val warning: Color,
    val warningSurface: Color,
    val danger: Color,
    val dangerSurface: Color,
)

val PaLightColors = PaColors(
    isDark = false,
    accent = Color(0xFF0D0D0D),
    onAccent = Color(0xFFFFFFFF),
    accentSoft = Color(0x0F000000),
    ink = Color(0xFF0D0D0D),
    secondary = Color(0xFF5D5D5D),
    canvas = Color(0xFFFFFFFF),
    rail = Color(0xFFF9F9F9),
    surface = Color(0xFFFFFFFF),
    surfaceElevated = Color(0xFFF4F4F5),
    divider = Color(0x14000000),          // rgba(0, 0, 0, 0.08)
    controlBorder = Color(0x24000000),    // rgba(0, 0, 0, 0.14)
    controlBorderStrong = Color(0x47000000),
    success = Color(0xFF0D7A52),
    successSurface = Color(0xFFECFDF5),
    warning = Color(0xFFB45309),
    warningSurface = Color(0xFFFFFBEB),
    danger = Color(0xFFDC2626),
    dangerSurface = Color(0xFFFEF2F2),
)

val PaDarkColors = PaColors(
    isDark = true,
    accent = Color(0xFFFFFFFF),
    onAccent = Color(0xFF0D0D0D),
    accentSoft = Color(0x14FFFFFF),
    ink = Color(0xFFECECEC),
    secondary = Color(0xFFA1A1AA),
    canvas = Color(0xFF212121),
    rail = Color(0xFF171717),
    surface = Color(0xFF2A2A2A),
    surfaceElevated = Color(0xFF323232),
    divider = Color(0x17FFFFFF),          // rgba(255, 255, 255, 0.09)
    controlBorder = Color(0x26FFFFFF),    // rgba(255, 255, 255, 0.15)
    controlBorderStrong = Color(0x4DFFFFFF),
    success = Color(0xFF34D399),
    successSurface = Color(0x1F34D399),
    warning = Color(0xFFFBBF24),
    warningSurface = Color(0x1FFBBF24),
    danger = Color(0xFFF87171),
    dangerSurface = Color(0x24F87171),
)

object PaShapeTokens {
    val xs = RoundedCornerShape(6.dp)
    val control = RoundedCornerShape(8.dp)
    val panel = RoundedCornerShape(12.dp)
    val dialog = RoundedCornerShape(16.dp)
    val composer = RoundedCornerShape(24.dp)
    val pill = RoundedCornerShape(9999.dp)
}

object PaMotion {
    val easeOut = CubicBezierEasing(0.23f, 1f, 0.32f, 1f)
    val easeDrawer = CubicBezierEasing(0.32f, 0.72f, 0f, 1f)
    const val fastMs = 140
    const val standardMs = 200
    const val drawerMs = 240
}

val LocalPaColors = staticCompositionLocalOf { PaLightColors }

val PaTypography = Typography(
    headlineLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 26.sp,
        lineHeight = 32.sp,
        letterSpacing = (-0.5).sp,
    ),
    headlineSmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 20.sp,
        lineHeight = 26.sp,
        letterSpacing = (-0.3).sp,
    ),
    titleMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 16.sp,
        lineHeight = 22.sp,
    ),
    bodyLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 15.sp,
        lineHeight = 25.5.sp, // 1.7x chat reading rhythm
    ),
    bodyMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 14.sp,
        lineHeight = 21.sp, // 1.5x default body
    ),
    bodySmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Normal,
        fontSize = 12.sp,
        lineHeight = 18.sp,
    ),
    labelLarge = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 14.sp,
        lineHeight = 20.sp,
    ),
    labelMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 12.sp,
        lineHeight = 16.sp,
        fontFeatureSettings = "tnum",
    ),
)

private val PaMaterialShapes = Shapes(
    extraSmall = PaShapeTokens.xs,
    small = PaShapeTokens.control,
    medium = PaShapeTokens.panel,
    large = PaShapeTokens.dialog,
    extraLarge = PaShapeTokens.composer,
)

@Composable
fun resolveDarkTheme(preference: ThemePreference): Boolean = when (preference) {
    ThemePreference.SYSTEM -> isSystemInDarkTheme()
    ThemePreference.LIGHT -> false
    ThemePreference.DARK -> true
}

@Composable
fun PersonalAgentTheme(
    themePreference: ThemePreference = ThemePreference.SYSTEM,
    content: @Composable () -> Unit,
) {
    val isDark = resolveDarkTheme(themePreference)
    val paColors = if (isDark) PaDarkColors else PaLightColors
    val colorScheme = if (isDark) {
        darkColorScheme(
            primary = paColors.accent,
            onPrimary = paColors.onAccent,
            background = paColors.canvas,
            onBackground = paColors.ink,
            surface = paColors.surface,
            onSurface = paColors.ink,
            surfaceVariant = paColors.rail,
            onSurfaceVariant = paColors.secondary,
            outline = paColors.controlBorder,
            outlineVariant = paColors.divider,
            error = paColors.danger,
            onError = Color.White,
        )
    } else {
        lightColorScheme(
            primary = paColors.accent,
            onPrimary = paColors.onAccent,
            background = paColors.canvas,
            onBackground = paColors.ink,
            surface = paColors.surface,
            onSurface = paColors.ink,
            surfaceVariant = paColors.rail,
            onSurfaceVariant = paColors.secondary,
            outline = paColors.controlBorder,
            outlineVariant = paColors.divider,
            error = paColors.danger,
            onError = Color.White,
        )
    }

    CompositionLocalProvider(LocalPaColors provides paColors) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = PaTypography,
            shapes = PaMaterialShapes,
            content = content,
        )
    }
}

object PaTheme {
    val colors: PaColors
        @Composable get() = LocalPaColors.current
}
