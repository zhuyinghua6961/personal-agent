package com.personalagent.feature.skills

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaConfirmDialog
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.MarketSkill
import com.personalagent.core.model.SkillMarketCatalog
import com.personalagent.core.network.SkillMarketRepository
import kotlinx.coroutines.launch
import java.util.Locale

private enum class SkillTab(val label: String) {
    DISCOVER("发现"),
    INSTALLED("已安装"),
}

private val SOURCE_LABELS = mapOf(
    "builtin" to "内置",
    "personal" to "我创建的",
    "community" to "社区",
)

private val ACTION_LABELS = mapOf(
    "install" to "安装",
    "enable" to "启用",
    "disable" to "禁用",
    "remove" to "删除",
    "publish" to "发布",
)

private data class SkillConfirmation(
    val skill: MarketSkill,
    val action: String,
)

@Composable
fun SkillMarketScreen(
    skillMarketRepository: SkillMarketRepository,
    onSkillsChanged: suspend () -> Unit,
    onToast: (String) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()

    var activeTab by rememberSaveable { mutableStateOf(SkillTab.DISCOVER) }
    var query by rememberSaveable { mutableStateOf("") }
    var catalog by remember { mutableStateOf<SkillMarketCatalog?>(null) }
    var loading by remember { mutableStateOf(true) }
    var reloadCounter by remember { mutableIntStateOf(0) }
    var pendingSkillId by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var confirmation by remember { mutableStateOf<SkillConfirmation?>(null) }

    LaunchedEffect(reloadCounter) {
        loading = true
        error = null
        skillMarketRepository.getCatalog()
            .onSuccess { catalog = it }
            .onFailure { error = it.message ?: "暂时无法加载技能。" }
        loading = false
    }

    fun executeAction(skill: MarketSkill, action: String) {
        if (pendingSkillId.isNotEmpty()) return
        scope.launch {
            pendingSkillId = skill.id
            error = null
            skillMarketRepository.executeAction(skill.id, action)
                .onSuccess {
                    val label = ACTION_LABELS[action] ?: action
                    onToast("${label}「${skill.name}」成功。")
                    confirmation = null
                    reloadCounter++
                    runCatching { onSkillsChanged() }
                }
                .onFailure { err ->
                    error = err.message ?: "操作失败，请重试。"
                    confirmation = null
                }
            pendingSkillId = ""
        }
    }

    val term = query.trim().lowercase(Locale.ROOT)
    val items = remember(catalog, activeTab, term) {
        val raw = when (activeTab) {
            SkillTab.DISCOVER -> catalog?.discover.orEmpty()
            SkillTab.INSTALLED -> catalog?.installed.orEmpty()
        }
        if (term.isEmpty()) {
            raw
        } else {
            raw.filter {
                it.name.lowercase(Locale.ROOT).contains(term) ||
                    it.description.lowercase(Locale.ROOT).contains(term)
            }
        }
    }

    Column(modifier = modifier.fillMaxSize().background(colors.canvas)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = "返回对话",
                    tint = colors.ink,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = "技能市场",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = { reloadCounter++ }, enabled = !loading) {
                Icon(
                    imageVector = Icons.Outlined.Refresh,
                    contentDescription = "刷新技能市场",
                    tint = colors.secondary,
                    modifier = Modifier.size(19.dp),
                )
            }
        }
        HorizontalDivider(color = colors.divider)

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.control)
                    .padding(3.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                SkillTab.entries.forEach { tab ->
                    val selected = tab == activeTab
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .clip(PaShapeTokens.xs)
                            .background(if (selected) colors.surface else colors.rail)
                            .clickable { activeTab = tab }
                            .padding(vertical = 8.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = tab.label,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (selected) colors.ink else colors.secondary,
                        )
                    }
                }
            }

            PaTextField(
                label = "",
                value = query,
                onValueChange = { query = it },
                placeholder = "搜索技能…",
            )
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (error != null) {
                item(key = "skill-error") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        PaBanner(text = error!!, tone = BannerTone.Error)
                        if (catalog == null) {
                            PaSecondaryButton(text = "重试", onClick = { reloadCounter++ })
                        }
                    }
                }
            }
            if (loading && catalog == null) {
                item(key = "skill-loading") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.padding(vertical = 12.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.ink)
                        Text(text = "正在加载技能…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                    }
                }
            } else if (catalog != null && items.isEmpty()) {
                item(key = "skill-empty") {
                    Text(
                        text = when {
                            term.isNotEmpty() -> "没有匹配的技能。"
                            activeTab == SkillTab.INSTALLED -> "暂无已安装技能。"
                            else -> "暂无可发现的技能。"
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.secondary,
                        modifier = Modifier.padding(vertical = 16.dp),
                    )
                }
            } else {
                items(items, key = { "${activeTab.name}-${it.id}" }) { skill ->
                    SkillCard(
                        skill = skill,
                        tab = activeTab,
                        busy = pendingSkillId.isNotEmpty(),
                        onAction = { action ->
                            if (action == "remove" || action == "publish") {
                                confirmation = SkillConfirmation(skill, action)
                            } else {
                                executeAction(skill, action)
                            }
                        },
                    )
                }
            }
            item(key = "skill-spacer") { Spacer(modifier = Modifier.height(16.dp)) }
        }
    }

    confirmation?.let { pending ->
        val isRemove = pending.action == "remove"
        PaConfirmDialog(
            title = if (isRemove) "删除技能" else "发布技能",
            message = if (isRemove) {
                "删除「${pending.skill.name}」？此账号将无法继续调用该技能。"
            } else {
                "发布「${pending.skill.name}」？其他用户可以在技能市场安装并使用其中的执行说明。"
            },
            confirmLabel = if (isRemove) "确认删除" else "确认发布",
            danger = isRemove,
            busy = pendingSkillId.isNotEmpty(),
            onConfirm = { executeAction(pending.skill, pending.action) },
            onDismiss = { confirmation = null },
        )
    }
}

@Composable
private fun SkillCard(
    skill: MarketSkill,
    tab: SkillTab,
    busy: Boolean,
    onAction: (String) -> Unit,
) {
    val colors = PaTheme.colors
    val sourceText = buildString {
        append(SOURCE_LABELS[skill.source] ?: skill.source)
        if (skill.published && skill.source == "personal") append(" · 已发布")
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(34.dp)
                    .clip(PaShapeTokens.control)
                    .background(colors.surface)
                    .border(1.dp, colors.divider, PaShapeTokens.control),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Outlined.AutoAwesome,
                    contentDescription = null,
                    tint = colors.ink,
                    modifier = Modifier.size(17.dp),
                )
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = skill.name,
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                Text(
                    text = sourceText,
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.secondary,
                )
            }
            if (tab == SkillTab.INSTALLED) {
                val enabled = skill.state == "enabled"
                Box(
                    modifier = Modifier
                        .clip(PaShapeTokens.pill)
                        .background(if (enabled) colors.successSurface else colors.surface)
                        .border(1.dp, colors.divider, PaShapeTokens.pill)
                        .padding(horizontal = 8.dp, vertical = 3.dp),
                ) {
                    Text(
                        text = if (enabled) "已启用" else "已禁用",
                        style = MaterialTheme.typography.labelMedium,
                        color = if (enabled) colors.success else colors.secondary,
                    )
                }
            }
        }

        if (skill.description.isNotBlank()) {
            Text(
                text = skill.description,
                style = MaterialTheme.typography.bodyMedium,
                color = colors.secondary,
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (tab == SkillTab.DISCOVER) {
                if (skill.state == "removed") {
                    PaPrimaryButton(
                        text = "安装",
                        onClick = { onAction("install") },
                        enabled = !busy,
                    )
                } else {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.CheckCircle,
                            contentDescription = null,
                            tint = if (skill.state == "disabled") colors.secondary else colors.success,
                            modifier = Modifier.size(15.dp),
                        )
                        Text(
                            text = when {
                                skill.locked -> "内置常驻"
                                skill.state == "disabled" -> "已禁用"
                                else -> "已安装"
                            },
                            style = MaterialTheme.typography.labelMedium,
                            color = if (skill.state == "disabled") colors.secondary else colors.success,
                        )
                    }
                }
            } else if (skill.locked) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.CheckCircle,
                        contentDescription = null,
                        tint = colors.success,
                        modifier = Modifier.size(15.dp),
                    )
                    Text(
                        text = "系统内置 · 默认开启",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.success,
                    )
                }
            } else {
                val enabled = skill.state == "enabled"
                PaSecondaryButton(
                    text = if (enabled) "禁用" else "启用",
                    onClick = { onAction(if (enabled) "disable" else "enable") },
                    enabled = !busy,
                )
                if (skill.source == "personal" && !skill.published) {
                    PaSecondaryButton(
                        text = "发布",
                        onClick = { onAction("publish") },
                        enabled = !busy,
                    )
                }
                Text(
                    text = "删除",
                    style = MaterialTheme.typography.labelLarge,
                    color = if (busy) colors.secondary else colors.danger,
                    modifier = Modifier
                        .clickable(enabled = !busy) { onAction("remove") }
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                )
            }
        }
    }
}
