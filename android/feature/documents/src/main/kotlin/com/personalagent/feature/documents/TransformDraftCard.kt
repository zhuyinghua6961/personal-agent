package com.personalagent.feature.documents

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.TableChart
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.TransformDraft
import com.personalagent.core.model.TransformPreviewRegion
import kotlinx.coroutines.launch

private fun statusLabel(status: String): String = when (status) {
    "pending" -> "待确认"
    "executed" -> "已确认并生成"
    "superseded" -> "已被新草案替代"
    "failed" -> "核验未通过"
    else -> status
}

@Composable
fun TransformDraftCard(
    draft: TransformDraft,
    canConfirm: Boolean,
    onConfirm: suspend (String) -> String?,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    var submitting by remember(draft.draftId) { mutableStateOf(false) }
    var error by remember(draft.draftId) { mutableStateOf<String?>(null) }
    var mappingsExpanded by remember(draft.draftId) { mutableStateOf(true) }

    val isPending = draft.status == "pending"
    val previewRegions = remember(draft.preview) {
        val preview = draft.preview ?: return@remember emptyList()
        if (!preview.regions.isNullOrEmpty()) {
            preview.regions!!
        } else {
            listOf(
                TransformPreviewRegion(
                    sheet = preview.sheet,
                    columns = preview.columns,
                    rows = preview.rows,
                    totalOutputRows = preview.totalOutputRows,
                ),
            )
        }
    }

    val statusColor = when (draft.status) {
        "executed" -> colors.success
        "failed" -> colors.danger
        else -> colors.secondary
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.controlBorder, PaShapeTokens.panel)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.weight(1f),
            ) {
                Icon(
                    imageVector = Icons.Outlined.TableChart,
                    contentDescription = null,
                    tint = colors.ink,
                    modifier = Modifier.size(18.dp),
                )
                Text(
                    text = draft.outputFilename.ifBlank { "表格映射草案" },
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                modifier = Modifier
                    .clip(PaShapeTokens.pill)
                    .background(colors.surface)
                    .border(1.dp, colors.divider, PaShapeTokens.pill)
                    .padding(horizontal = 8.dp, vertical = 3.dp),
            ) {
                if (draft.status == "executed") {
                    Icon(
                        imageVector = Icons.Outlined.CheckCircle,
                        contentDescription = null,
                        tint = colors.success,
                        modifier = Modifier.size(13.dp),
                    )
                }
                Text(
                    text = statusLabel(draft.status),
                    style = MaterialTheme.typography.labelMedium,
                    color = statusColor,
                )
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            draft.templateName?.takeIf { it.isNotBlank() }?.let {
                MetaLine("目标模板：", it)
            }
            val sources = draft.sources.orEmpty()
            if (sources.isNotEmpty()) {
                val text = sources.joinToString("；") { src ->
                    buildString {
                        append(src.fileName?.takeIf { it.isNotBlank() } ?: src.alias)
                        if (!src.sheet.isNullOrBlank()) append(" (${src.sheet})")
                        if (src.validRows != null) append(" · 有效 ${src.validRows} 行")
                    }
                }
                MetaLine("源数据表：", text)
            }
            val formulaCols = draft.formulaColumns.orEmpty()
            if (formulaCols.isNotEmpty()) {
                MetaLine("保留公式列：", formulaCols.joinToString("、"))
            }
            val ops = draft.operations.orEmpty()
            if (ops.isNotEmpty()) {
                MetaLine("转换步骤：", ops.joinToString(" → "))
            }
        }

        val warnings = draft.warnings.orEmpty()
        if (warnings.isNotEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .background(colors.warningSurface)
                    .border(1.dp, colors.warning.copy(alpha = 0.35f), PaShapeTokens.control)
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                warnings.forEach { warn ->
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.WarningAmber,
                            contentDescription = null,
                            tint = colors.warning,
                            modifier = Modifier
                                .padding(top = 1.dp)
                                .size(15.dp),
                        )
                        Text(
                            text = warn.message,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                        )
                    }
                }
            }
        }

        val mappings = draft.mappings.orEmpty()
        if (mappings.isNotEmpty()) {
            CollapsibleSection(
                title = "字段映射清单（${mappings.size} 列）",
                expanded = mappingsExpanded,
                onToggle = { mappingsExpanded = !mappingsExpanded },
            ) {
                ScrollableDataTable(
                    headers = listOf("源列 / 规则", "目标位置", "目标类型", "必填"),
                    rows = mappings.map { item ->
                        val loc = buildString {
                            append(item.targetSheet)
                            append('!')
                            append(item.targetCol)
                            if (item.startRow != null) append(item.startRow)
                            if (!item.targetHeader.isNullOrBlank()) append(" (${item.targetHeader})")
                        }
                        val typeText = buildString {
                            append(item.targetType)
                            if (item.scale != null) append("（${item.scale} 位小数）")
                        }
                        listOf(
                            item.source,
                            loc,
                            typeText,
                            if (item.required == true) "是" else "否",
                        )
                    },
                    emptyText = "暂无字段映射",
                )
            }
        }

        previewRegions.forEachIndexed { index, region ->
            val columns = region.columns.orEmpty()
            if (columns.isNotEmpty()) {
                var expanded by remember(draft.draftId, index) { mutableStateOf(true) }
                val rows = region.rows.orEmpty()
                val sheetName = region.sheet?.takeIf { it.isNotBlank() } ?: "目标表"
                val totalRows = region.totalOutputRows ?: rows.size
                CollapsibleSection(
                    title = "试算预览（$sheetName · 展示前 ${rows.size} 行 / 共 $totalRows 行）",
                    expanded = expanded,
                    onToggle = { expanded = !expanded },
                ) {
                    ScrollableDataTable(
                        headers = columns,
                        rows = rows,
                        emptyText = "无输出数据行",
                    )
                }
            }
        }

        val checks = draft.preflightChecks.orEmpty()
        if (checks.isNotEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .background(colors.surface)
                    .border(1.dp, colors.divider, PaShapeTokens.control)
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = "预对账核验",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.ink,
                )
                checks.forEach { check ->
                    val detail = if (check.kind == "rows") {
                        "预期 ${check.expectedRows ?: "—"} 行，实际 ${check.actualRows ?: "—"} 行"
                    } else {
                        buildString {
                            append(check.sourceSum ?: "—")
                            append(" → ")
                            append(check.targetSum ?: "—")
                            if (!check.delta.isNullOrBlank()) append("（差额 ${check.delta}）")
                        }
                    }
                    Text(
                        text = "• ${check.name.orEmpty().ifBlank { "汇总核对" }} · $detail · ${check.status.orEmpty()}",
                        style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                        color = colors.secondary,
                    )
                }
            }
        }

        error?.let {
            Text(text = it, style = MaterialTheme.typography.bodySmall, color = colors.danger)
        }

        if (isPending) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                PaPrimaryButton(
                    text = if (submitting) "正在提交生成…" else "确认生成成品表",
                    onClick = {
                        if (!canConfirm || submitting) return@PaPrimaryButton
                        scope.launch {
                            submitting = true
                            error = null
                            val failure = onConfirm(draft.draftId)
                            if (failure != null) error = failure
                            submitting = false
                        }
                    },
                    enabled = canConfirm,
                    loading = submitting,
                )
                Text(
                    text = "如需修改列映射或换算口径，直接在下方对话回复即可重新试算。",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
        } else {
            Text(
                text = statusLabel(draft.status),
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
            )
        }
    }
}

@Composable
private fun MetaLine(label: String, value: String) {
    val colors = PaTheme.colors
    Row(modifier = Modifier.fillMaxWidth()) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            fontWeight = FontWeight.SemiBold,
            color = colors.ink,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodySmall,
            color = colors.secondary,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun CollapsibleSection(
    title: String,
    expanded: Boolean,
    onToggle: () -> Unit,
    content: @Composable () -> Unit,
) {
    val colors = PaTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PaShapeTokens.xs)
                .clickable(onClick = onToggle)
                .padding(vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            Icon(
                imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                contentDescription = null,
                tint = colors.secondary,
                modifier = Modifier.size(16.dp),
            )
        }
        AnimatedVisibility(visible = expanded) {
            content()
        }
    }
}

@Composable
private fun ScrollableDataTable(
    headers: List<String>,
    rows: List<List<String>>,
    emptyText: String,
) {
    val colors = PaTheme.colors
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.control)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.control)
            .horizontalScroll(rememberScrollState()),
    ) {
        Column(modifier = Modifier.width(IntrinsicSize.Max)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.surfaceElevated),
            ) {
                headers.forEach { title ->
                    Box(
                        modifier = Modifier
                            .widthIn(min = 96.dp, max = 220.dp)
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                    ) {
                        Text(
                            text = title,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                        )
                    }
                }
            }
            if (rows.isEmpty()) {
                HorizontalDivider(color = colors.divider)
                Text(
                    text = emptyText,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                )
            } else {
                rows.forEach { row ->
                    HorizontalDivider(color = colors.divider)
                    Row(modifier = Modifier.fillMaxWidth()) {
                        headers.indices.forEach { idx ->
                            Box(
                                modifier = Modifier
                                    .widthIn(min = 96.dp, max = 220.dp)
                                    .padding(horizontal = 10.dp, vertical = 7.dp),
                            ) {
                                Text(
                                    text = row.getOrNull(idx).orEmpty(),
                                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                    color = colors.ink,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
