package com.personalagent.feature.profile

import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.PatchUserPreferencesRequest
import com.personalagent.core.model.UserPreferences
import com.personalagent.core.model.UserProfile
import com.personalagent.core.network.ProfileAndImRepository
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProfileEditSheet(
    initialProfile: UserProfile?,
    profileRepository: ProfileAndImRepository,
    onProfileUpdated: (UserProfile) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var profile by remember { mutableStateOf(initialProfile) }
    var nickname by remember { mutableStateOf(initialProfile?.nickname.orEmpty()) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var avatarFailedUrl by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        busy = true
        profileRepository.getProfile()
            .onSuccess { latest ->
                profile = latest
                nickname = latest.nickname
                onProfileUpdated(latest)
                error = null
            }
            .onFailure { error = "无法读取用户资料，请重试。" }
        busy = false
    }

    val avatarPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri: Uri? ->
        if (uri == null || busy) return@rememberLauncherForActivityResult
        scope.launch {
            busy = true
            error = null
            notice = null
            val resolver = context.contentResolver
            val mime = resolver.getType(uri)
            var fileName = "avatar.jpg"
            var size = -1L
            runCatching {
                resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                    if (c.moveToFirst()) {
                        val nIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        val sIdx = c.getColumnIndex(OpenableColumns.SIZE)
                        if (nIdx >= 0 && !c.isNull(nIdx)) fileName = c.getString(nIdx) ?: fileName
                        if (sIdx >= 0 && !c.isNull(sIdx)) size = c.getLong(sIdx)
                    }
                }
            }
            profileRepository.uploadAvatar(
                fileName = fileName,
                contentType = mime,
                contentLength = size,
                openStream = { resolver.openInputStream(uri) },
            ).onSuccess { latest ->
                profile = latest
                onProfileUpdated(latest)
                notice = "头像已保存。"
            }.onFailure { err ->
                error = err.message ?: "上传头像失败，请重试。"
            }
            busy = false
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        sheetState = sheetState,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(text = "编辑资料", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                IconButton(onClick = { if (!busy) onDismiss() }, enabled = !busy) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭资料",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                val avatarUrl = profile?.avatarUrl.orEmpty()
                Box(
                    modifier = Modifier
                        .size(56.dp)
                        .clip(CircleShape)
                        .background(colors.rail)
                        .border(1.dp, colors.controlBorder, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    if (avatarUrl.isNotEmpty() && avatarFailedUrl != avatarUrl) {
                        AsyncImage(
                            model = avatarUrl,
                            contentDescription = "用户头像",
                            contentScale = ContentScale.Crop,
                            onError = { avatarFailedUrl = avatarUrl },
                            modifier = Modifier.size(56.dp).clip(CircleShape),
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Outlined.Person,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(26.dp),
                        )
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    PaSecondaryButton(
                        text = if (avatarUrl.isNotEmpty()) "更换头像" else "上传头像",
                        onClick = {
                            avatarPicker.launch(
                                PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                            )
                        },
                        enabled = !busy,
                    )
                    Text(
                        text = "JPEG、PNG、GIF、WebP，最大 5 MiB",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
            }

            PaTextField(
                label = "昵称",
                value = nickname,
                onValueChange = { if (it.length <= 64) nickname = it },
                enabled = !busy,
            )

            error?.let { PaBanner(text = it, tone = BannerTone.Error) }
            notice?.let { PaBanner(text = it, tone = BannerTone.Notice) }

            PaPrimaryButton(
                text = "保存昵称",
                onClick = {
                    val trimmed = nickname.trim()
                    if (trimmed.isEmpty() || busy) return@PaPrimaryButton
                    scope.launch {
                        busy = true
                        error = null
                        notice = null
                        profileRepository.updateNickname(trimmed)
                            .onSuccess { latest ->
                                profile = latest
                                nickname = latest.nickname
                                onProfileUpdated(latest)
                                notice = "昵称已保存。"
                            }
                            .onFailure { error = it.message ?: "保存失败，请重试。" }
                        busy = false
                    }
                },
                enabled = nickname.trim().isNotEmpty(),
                loading = busy,
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(modifier = Modifier.height(12.dp))
        }
    }
}

private val RESPONSE_STYLE_OPTIONS = listOf(
    "default" to "默认",
    "concise" to "简洁直接",
    "professional" to "专业严谨",
    "detailed" to "详细解释",
    "casual" to "轻松自然",
)

private val REPLY_LANGUAGE_OPTIONS = listOf(
    "follow" to "跟随提问",
    "zh-CN" to "简体中文",
    "en" to "English",
)

private val DEFAULT_PREFERENCES = UserPreferences(
    formOfAddress = "",
    responseStyle = "default",
    replyLanguage = "follow",
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PreferencesSheet(
    profileRepository: ProfileAndImRepository,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var saved by remember { mutableStateOf<UserPreferences?>(null) }
    var draft by remember { mutableStateOf(DEFAULT_PREFERENCES) }
    var busyLabel by remember { mutableStateOf<String?>("正在读取个人偏好…") }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }

    suspend fun load() {
        busyLabel = "正在读取个人偏好…"
        error = null
        profileRepository.getPreferences()
            .onSuccess { latest ->
                saved = latest
                draft = latest
            }
            .onFailure { error = "无法读取个人偏好，请重试。" }
        busyLabel = null
    }

    LaunchedEffect(Unit) { load() }

    val currentSaved = saved
    val dirty = currentSaved != null && currentSaved != draft
    val canReset = currentSaved != null && (dirty || currentSaved != DEFAULT_PREFERENCES)
    val isBusy = busyLabel != null

    ModalBottomSheet(
        onDismissRequest = { if (!isBusy) onDismiss() },
        sheetState = sheetState,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(text = "个人偏好", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                IconButton(onClick = { if (!isBusy) onDismiss() }, enabled = !isBusy) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭个人偏好",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            if (currentSaved == null) {
                if (isBusy) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.padding(vertical = 12.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.ink)
                        Text(text = busyLabel!!, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                    }
                } else if (error != null) {
                    PaBanner(text = error!!, tone = BannerTone.Error)
                    PaSecondaryButton(text = "重试", onClick = { scope.launch { load() } })
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 440.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    PaTextField(
                        label = "怎么称呼你",
                        value = draft.formOfAddress,
                        onValueChange = { if (it.length <= 40) draft = draft.copy(formOfAddress = it) },
                        supportingText = "选填，最多 40 个字符。留空时，助手会自然回复。",
                        enabled = !isBusy,
                    )

                    OptionChipGroup(
                        label = "表达风格",
                        options = RESPONSE_STYLE_OPTIONS,
                        selected = draft.responseStyle,
                        enabled = !isBusy,
                        onSelect = { draft = draft.copy(responseStyle = it) },
                    )

                    OptionChipGroup(
                        label = "回复语言",
                        options = REPLY_LANGUAGE_OPTIONS,
                        selected = draft.replyLanguage,
                        enabled = !isBusy,
                        onSelect = { draft = draft.copy(replyLanguage = it) },
                    )

                    error?.let { PaBanner(text = it, tone = BannerTone.Error) }
                    if (busyLabel != null) {
                        Text(text = busyLabel!!, style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                    } else if (!notice.isNullOrBlank()) {
                        PaBanner(text = notice!!, tone = BannerTone.Notice)
                    }
                }

                HorizontalDivider(color = colors.divider)

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    PaSecondaryButton(
                        text = "恢复默认",
                        onClick = {
                            if (isBusy || !canReset) return@PaSecondaryButton
                            scope.launch {
                                busyLabel = "正在恢复默认偏好…"
                                error = null
                                notice = null
                                profileRepository.patchPreferences(
                                    PatchUserPreferencesRequest(
                                        formOfAddress = DEFAULT_PREFERENCES.formOfAddress,
                                        responseStyle = DEFAULT_PREFERENCES.responseStyle,
                                        replyLanguage = DEFAULT_PREFERENCES.replyLanguage,
                                    ),
                                ).onSuccess { latest ->
                                    saved = latest
                                    draft = latest
                                    notice = "已恢复默认偏好。"
                                }.onFailure { error = it.message ?: "保存失败，请重试。" }
                                busyLabel = null
                            }
                        },
                        enabled = !isBusy && canReset,
                        modifier = Modifier.weight(1f),
                    )
                    PaPrimaryButton(
                        text = "保存偏好",
                        onClick = {
                            if (isBusy || !dirty) return@PaPrimaryButton
                            scope.launch {
                                busyLabel = "正在保存个人偏好…"
                                error = null
                                notice = null
                                val patch = PatchUserPreferencesRequest(
                                    formOfAddress = if (currentSaved.formOfAddress != draft.formOfAddress) draft.formOfAddress else null,
                                    responseStyle = if (currentSaved.responseStyle != draft.responseStyle) draft.responseStyle else null,
                                    replyLanguage = if (currentSaved.replyLanguage != draft.replyLanguage) draft.replyLanguage else null,
                                )
                                profileRepository.patchPreferences(patch)
                                    .onSuccess { latest ->
                                        saved = latest
                                        draft = latest
                                        notice = "个人偏好已保存。"
                                    }
                                    .onFailure { error = it.message ?: "保存失败，请重试。" }
                                busyLabel = null
                            }
                        },
                        enabled = !isBusy && dirty,
                        loading = isBusy,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
private fun OptionChipGroup(
    label: String,
    options: List<Pair<String, String>>,
    selected: String,
    enabled: Boolean,
    onSelect: (String) -> Unit,
) {
    val colors = PaTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(text = label, style = MaterialTheme.typography.labelMedium, color = colors.secondary)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            options.forEach { (id, title) ->
                val active = id == selected
                Box(
                    modifier = Modifier
                        .clip(PaShapeTokens.pill)
                        .background(if (active) colors.accent else colors.rail)
                        .border(1.dp, if (active) colors.accent else colors.controlBorder, PaShapeTokens.pill)
                        .clickable(enabled = enabled) { onSelect(id) }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.labelMedium,
                        color = if (active) colors.onAccent else colors.ink,
                    )
                }
            }
        }
    }
}
