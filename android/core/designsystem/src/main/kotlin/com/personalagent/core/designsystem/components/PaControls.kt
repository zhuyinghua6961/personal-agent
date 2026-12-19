package com.personalagent.core.designsystem.components

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.DarkMode
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.LightMode
import androidx.compose.material.icons.outlined.Monitor
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.personalagent.core.designsystem.theme.PaMotion
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ThemePreference

@Composable
fun PaPrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
) {
    val colors = PaTheme.colors
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed && enabled && !loading) 0.97f else 1f,
        animationSpec = tween(PaMotion.fastMs, easing = PaMotion.easeOut),
        label = "primaryButtonScale",
    )

    Button(
        onClick = onClick,
        enabled = enabled && !loading,
        interactionSource = interaction,
        shape = PaShapeTokens.control,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = colors.accent,
            contentColor = colors.onAccent,
            disabledContainerColor = colors.accent.copy(alpha = 0.45f),
            disabledContentColor = colors.onAccent.copy(alpha = 0.75f),
        ),
        modifier = modifier
            .scale(scale)
            .defaultMinSize(minHeight = 44.dp),
    ) {
        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.size(16.dp),
                strokeWidth = 2.dp,
                color = colors.onAccent,
            )
            Spacer(modifier = Modifier.width(8.dp))
        }
        Text(text = text, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
fun PaSecondaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val colors = PaTheme.colors
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed && enabled) 0.97f else 1f,
        animationSpec = tween(PaMotion.fastMs, easing = PaMotion.easeOut),
        label = "secondaryButtonScale",
    )

    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        interactionSource = interaction,
        shape = PaShapeTokens.control,
        border = BorderStroke(1.dp, colors.controlBorder),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = colors.surface,
            contentColor = colors.ink,
            disabledContentColor = colors.secondary.copy(alpha = 0.6f),
        ),
        modifier = modifier
            .scale(scale)
            .defaultMinSize(minHeight = 44.dp),
    ) {
        Text(text = text, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
fun PaTextField(
    label: String,
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = "",
    supportingText: String? = null,
    errorText: String? = null,
    enabled: Boolean = true,
    readOnly: Boolean = false,
    singleLine: Boolean = true,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    trailingIcon: (@Composable () -> Unit)? = null,
) {
    val colors = PaTheme.colors
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (label.isNotBlank()) {
            Text(
                text = label,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
            )
        }
        OutlinedTextField(
            value = value,
            onValueChange = onValueChange,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp),
            enabled = enabled,
            readOnly = readOnly,
            singleLine = singleLine,
            isError = errorText != null,
            placeholder = if (placeholder.isNotEmpty()) {
                { Text(text = placeholder, color = colors.secondary, style = MaterialTheme.typography.bodyMedium) }
            } else {
                null
            },
            trailingIcon = trailingIcon,
            visualTransformation = visualTransformation,
            keyboardOptions = keyboardOptions,
            keyboardActions = keyboardActions,
            textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.ink),
            shape = PaShapeTokens.control,
            colors = OutlinedTextFieldDefaults.colors(
                focusedContainerColor = if (readOnly) colors.rail else colors.surface,
                unfocusedContainerColor = if (readOnly) colors.rail else colors.surface,
                disabledContainerColor = colors.rail,
                focusedBorderColor = colors.ink,
                unfocusedBorderColor = colors.controlBorder,
                errorBorderColor = colors.danger,
                cursorColor = colors.ink,
                focusedTextColor = colors.ink,
                unfocusedTextColor = colors.ink,
            ),
        )
        if (errorText != null) {
            Text(text = errorText, color = colors.danger, style = MaterialTheme.typography.bodySmall)
        } else if (supportingText != null) {
            Text(text = supportingText, color = colors.secondary, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
fun PaPasswordField(
    label: String,
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = "",
    supportingText: String? = null,
    errorText: String? = null,
    enabled: Boolean = true,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
) {
    var visible by rememberSaveable { mutableStateOf(false) }
    PaTextField(
        label = label,
        value = value,
        onValueChange = onValueChange,
        modifier = modifier,
        placeholder = placeholder,
        supportingText = supportingText,
        errorText = errorText,
        enabled = enabled,
        keyboardOptions = keyboardOptions,
        keyboardActions = keyboardActions,
        visualTransformation = if (visible) VisualTransformation.None else PasswordVisualTransformation(),
        trailingIcon = {
            IconButton(onClick = { visible = !visible }, enabled = enabled) {
                Icon(
                    imageVector = if (visible) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                    contentDescription = if (visible) "隐藏$label" else "显示$label",
                    tint = PaTheme.colors.secondary,
                    modifier = Modifier.size(18.dp),
                )
            }
        },
    )
}

enum class BannerTone { Notice, Error }

@Composable
fun PaBanner(
    text: String,
    tone: BannerTone,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val container = when (tone) {
        BannerTone.Notice -> colors.rail
        BannerTone.Error -> colors.dangerSurface
    }
    val borderColor = when (tone) {
        BannerTone.Notice -> colors.divider
        BannerTone.Error -> colors.danger.copy(alpha = 0.3f)
    }
    val contentColor = when (tone) {
        BannerTone.Notice -> colors.ink
        BannerTone.Error -> colors.danger
    }
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(container)
            .border(1.dp, borderColor, PaShapeTokens.control)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Icon(
            imageVector = if (tone == BannerTone.Error) Icons.Outlined.ErrorOutline else Icons.Outlined.Info,
            contentDescription = null,
            tint = contentColor,
            modifier = Modifier
                .padding(top = 1.dp)
                .size(16.dp),
        )
        Text(
            text = text,
            color = contentColor,
            style = MaterialTheme.typography.bodyMedium,
        )
    }
}

@Composable
fun ConnectionDot(
    label: String,
    connected: Boolean,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val dotColor = if (connected) colors.success else colors.warning
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = label,
            color = colors.secondary,
            fontSize = 12.sp,
            style = MaterialTheme.typography.labelMedium,
        )
    }
}

@Composable
fun ThemePreferenceSwitcher(
    current: ThemePreference,
    onSelect: (ThemePreference) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val items = listOf(
        Triple(ThemePreference.SYSTEM, Icons.Outlined.Monitor, "跟随系统"),
        Triple(ThemePreference.LIGHT, Icons.Outlined.LightMode, "浅色模式"),
        Triple(ThemePreference.DARK, Icons.Outlined.DarkMode, "暗色模式"),
    )
    Row(
        modifier = modifier
            .clip(PaShapeTokens.control)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.control)
            .padding(2.dp),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        items.forEach { (pref, icon, label) ->
            val active = pref == current
            Box(
                modifier = Modifier
                    .clip(PaShapeTokens.xs)
                    .background(if (active) colors.surface else Color.Transparent)
                    .then(
                        if (active) Modifier.border(1.dp, colors.divider, PaShapeTokens.xs)
                        else Modifier,
                    )
                    .semantics {
                        selected = active
                        contentDescription = label
                    }
                    .clickable(role = Role.RadioButton) { onSelect(pref) }
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = if (active) colors.ink else colors.secondary,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
    }
}
