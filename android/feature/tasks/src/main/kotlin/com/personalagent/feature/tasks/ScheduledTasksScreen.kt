package com.personalagent.feature.tasks

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Schedule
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
import com.personalagent.core.model.ChatModel
import com.personalagent.core.model.ConversationSummary
import com.personalagent.core.model.SaveScheduledTaskRequest
import com.personalagent.core.model.ScheduleCalendarTime
import com.personalagent.core.model.ScheduledTask
import com.personalagent.core.model.ScheduledTaskRun
import com.personalagent.core.network.ScheduledTasksRepository
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val TASK_STATE_LABELS = mapOf(
    "active" to "启用",
    "paused" to "暂停",
    "completed" to "已完成",
    "queued" to "待派发",
    "ready" to "等待执行",
    "running" to "执行中",
    "succeeded" to "成功",
    "failed" to "失败",
    "skipped" to "已跳过",
    "cancelled" to "已取消",
    "pending" to "待交付",
    "delivered" to "已交付",
)

private val TRIGGER_LABELS = mapOf(
    "scheduled" to "定时",
    "manual" to "手动",
    "retry" to "重跑",
)

private val WEEKDAY_LABELS = listOf("周一", "周二", "周三", "周四", "周五", "周六", "周日")

@Composable
fun ScheduledTasksScreen(
    conversations: List<ConversationSummary>,
    models: List<ChatModel>,
    preferredModelId: String,
    tasksRepository: ScheduledTasksRepository,
    onOpenConversation: (String, String?) -> Unit,
    onToast: (String) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()

    var tasks by remember { mutableStateOf<List<ScheduledTask>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var working by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    var inspectingTaskId by remember { mutableStateOf("") }
    var runs by remember { mutableStateOf<List<ScheduledTaskRun>>(emptyList()) }
    var olderRuns by remember { mutableStateOf<List<ScheduledTaskRun>>(emptyList()) }
    var runCursor by remember { mutableStateOf<String?>(null) }

    var formOpen by remember { mutableStateOf(false) }
    var editingTask by remember { mutableStateOf<ScheduledTask?>(null) }
    var deletingTask by remember { mutableStateOf<ScheduledTask?>(null) }

    suspend fun refreshAll(showError: Boolean = true) {
        tasksRepository.listTasks()
            .onSuccess {
                tasks = it
                if (showError) error = null
            }
            .onFailure { if (showError) error = it.message ?: "无法加载任务。" }
        if (inspectingTaskId.isNotBlank()) {
            tasksRepository.listRuns(inspectingTaskId)
                .onSuccess { res ->
                    runs = res.runs
                    if (olderRuns.isEmpty()) runCursor = res.nextCursor
                }
        }
        loading = false
    }

    LaunchedEffect(inspectingTaskId, working) {
        if (working) return@LaunchedEffect
        refreshAll(showError = true)
        while (true) {
            delay(5_000L)
            refreshAll(showError = false)
        }
    }

    fun executeAction(feedback: String?, block: suspend () -> Result<Unit>) {
        if (working) return
        scope.launch {
            working = true
            error = null
            block()
                .onSuccess {
                    if (!feedback.isNullOrBlank()) onToast(feedback)
                    refreshAll(showError = false)
                }
                .onFailure { error = it.message ?: "请求失败。" }
            working = false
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
                text = "定时任务",
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            PaPrimaryButton(
                text = "新建任务",
                onClick = {
                    editingTask = null
                    formOpen = true
                },
                enabled = !working,
            )
        }
        HorizontalDivider(color = colors.divider)

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (error != null) {
                item(key = "tasks-err") { PaBanner(text = error!!, tone = BannerTone.Error) }
            }
            if (loading && tasks.isEmpty()) {
                item(key = "tasks-loading") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.ink)
                        Text(text = "正在加载任务…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                    }
                }
            } else if (!loading && tasks.isEmpty()) {
                item(key = "tasks-empty") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Schedule,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(26.dp),
                        )
                        Text(text = "还没有定时任务。", style = MaterialTheme.typography.bodyMedium, color = colors.secondary)
                    }
                }
            } else {
                items(tasks, key = { it.id }) { task ->
                    val conv = conversations.firstOrNull { it.id == task.conversationId }
                    val inspecting = inspectingTaskId == task.id
                    val mergedRuns = remember(runs, olderRuns, inspecting) {
                        if (!inspecting) {
                            emptyList()
                        } else {
                            runs + olderRuns.filter { old -> runs.none { it.id == old.id } }
                        }
                    }

                    TaskCard(
                        task = task,
                        conversationLabel = when {
                            conv != null -> conv.title + if (conv.archived) "（已归档）" else ""
                            !task.conversationId.isNullOrBlank() -> "已关联对话"
                            else -> "首次运行时创建对话"
                        },
                        inspecting = inspecting,
                        runs = mergedRuns,
                        hasMoreRuns = inspecting && !runCursor.isNullOrBlank(),
                        working = working,
                        onOpenConversation = onOpenConversation,
                        onEdit = {
                            editingTask = task
                            formOpen = true
                        },
                        onPause = { executeAction("任务已暂停") { tasksRepository.pauseTask(task.id) } },
                        onResume = { executeAction("任务已恢复") { tasksRepository.resumeTask(task.id) } },
                        onRunNow = {
                            inspectingTaskId = task.id
                            runs = emptyList()
                            olderRuns = emptyList()
                            runCursor = null
                            executeAction("已触发立即运行") { tasksRepository.runTaskNow(task.id) }
                        },
                        onToggleHistory = {
                            runs = emptyList()
                            olderRuns = emptyList()
                            runCursor = null
                            inspectingTaskId = if (inspecting) "" else task.id
                        },
                        onDelete = { deletingTask = task },
                        onCancelRun = { runId -> executeAction("已取消运行") { tasksRepository.cancelRun(task.id, runId) } },
                        onRetryRun = { runId -> executeAction("已触发重跑") { tasksRepository.retryRun(task.id, runId) } },
                        onRedeliverRun = { runId -> executeAction("已重试交付") { tasksRepository.redeliverRun(task.id, runId) } },
                        onLoadOlderRuns = {
                            val cursor = runCursor ?: return@TaskCard
                            scope.launch {
                                working = true
                                tasksRepository.listRuns(task.id, before = cursor)
                                    .onSuccess { res ->
                                        olderRuns = olderRuns + res.runs
                                        runCursor = res.nextCursor
                                    }
                                    .onFailure { error = it.message ?: "无法加载更多运行记录。" }
                                working = false
                            }
                        },
                    )
                }
            }
            item(key = "tasks-spacer") { Spacer(modifier = Modifier.height(16.dp)) }
        }
    }

    if (formOpen) {
        ScheduledTaskFormSheet(
            editingTask = editingTask,
            conversationContext = null,
            models = models,
            preferredModelId = preferredModelId,
            tasksRepository = tasksRepository,
            onSaved = {
                formOpen = false
                onToast(if (editingTask != null) "任务已更新" else "定时任务已创建")
                scope.launch { refreshAll(showError = false) }
            },
            onDismiss = { formOpen = false },
        )
    }

    deletingTask?.let { target ->
        PaConfirmDialog(
            title = "删除定时任务",
            message = "确定删除任务「${target.name}」？删除后将停止后续计划执行。",
            confirmLabel = "确认删除",
            danger = true,
            busy = working,
            onConfirm = {
                scope.launch {
                    working = true
                    tasksRepository.deleteTask(target.id)
                        .onSuccess {
                            tasks = tasks.filterNot { it.id == target.id }
                            if (inspectingTaskId == target.id) inspectingTaskId = ""
                            deletingTask = null
                            onToast("任务已删除")
                        }
                        .onFailure { err ->
                            error = err.message ?: "删除失败，请重试。"
                            deletingTask = null
                        }
                    working = false
                }
            },
            onDismiss = { deletingTask = null },
        )
    }
}

@Composable
private fun TaskCard(
    task: ScheduledTask,
    conversationLabel: String,
    inspecting: Boolean,
    runs: List<ScheduledTaskRun>,
    hasMoreRuns: Boolean,
    working: Boolean,
    onOpenConversation: (String, String?) -> Unit,
    onEdit: () -> Unit,
    onPause: () -> Unit,
    onResume: () -> Unit,
    onRunNow: () -> Unit,
    onToggleHistory: () -> Unit,
    onDelete: () -> Unit,
    onCancelRun: (String) -> Unit,
    onRetryRun: (String) -> Unit,
    onRedeliverRun: (String) -> Unit,
    onLoadOlderRuns: () -> Unit,
) {
    val colors = PaTheme.colors
    val nextText = if (task.state == "active" && !task.nextAt.isNullOrBlank()) {
        "下次 ${ScheduleTimeHelper.formatDisplay(task.nextAt, task.schedule.timeZone)}"
    } else {
        "没有待执行的计划"
    }
    val stateColor = when (task.state) {
        "active" -> colors.success
        "paused" -> colors.warning
        else -> colors.secondary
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
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(text = task.name, style = MaterialTheme.typography.titleMedium, color = colors.ink)
                Text(
                    text = "$nextText · ${task.schedule.timeZone}",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
            Box(
                modifier = Modifier
                    .clip(PaShapeTokens.pill)
                    .background(colors.surface)
                    .border(1.dp, colors.divider, PaShapeTokens.pill)
                    .padding(horizontal = 8.dp, vertical = 3.dp),
            ) {
                Text(
                    text = TASK_STATE_LABELS[task.state] ?: task.state,
                    style = MaterialTheme.typography.labelMedium,
                    color = stateColor,
                )
            }
        }

        Text(text = task.instruction, style = MaterialTheme.typography.bodyMedium, color = colors.ink)
        Text(text = conversationLabel, style = MaterialTheme.typography.bodySmall, color = colors.secondary)

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!task.conversationId.isNullOrBlank()) {
                TaskActionChip("打开对话", enabled = true) { onOpenConversation(task.conversationId!!, null) }
            }
            if (task.state == "active" || task.state == "paused") {
                TaskActionChip("编辑", enabled = !working, onClick = onEdit)
            }
            if (task.state == "active") {
                TaskActionChip("暂停", enabled = !working, onClick = onPause)
            }
            if (task.state == "paused") {
                TaskActionChip("恢复", enabled = !working, onClick = onResume)
            }
            TaskActionChip("立即运行", enabled = !working, onClick = onRunNow)
            TaskActionChip(if (inspecting) "收起历史" else "运行历史", enabled = true, onClick = onToggleHistory)
            TaskActionChip("删除", danger = true, enabled = !working, onClick = onDelete)
        }

        if (inspecting) {
            HorizontalDivider(color = colors.divider)
            if (runs.isEmpty()) {
                Text(text = "暂无运行记录。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    runs.forEach { run ->
                        val statusText = buildString {
                            append(TRIGGER_LABELS[run.trigger] ?: run.trigger)
                            append(" · ")
                            append(TASK_STATE_LABELS[run.status] ?: run.status)
                            if (!run.deliveryStatus.isNullOrBlank()) {
                                append(" · ")
                                append(TASK_STATE_LABELS[run.deliveryStatus] ?: run.deliveryStatus)
                            }
                        }
                        val errCode = run.errorCode ?: run.deliveryErrorCode
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(PaShapeTokens.control)
                                .background(colors.surface)
                                .border(1.dp, colors.divider, PaShapeTokens.control)
                                .padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = ScheduleTimeHelper.formatDisplay(run.scheduledAt ?: run.requestedAt, task.schedule.timeZone),
                                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                    color = colors.ink,
                                )
                                Text(
                                    text = statusText,
                                    style = MaterialTheme.typography.labelMedium,
                                    color = if (run.status == "failed") colors.danger else colors.secondary,
                                )
                            }
                            if (!errCode.isNullOrBlank()) {
                                Text(
                                    text = if (errCode == "BILLING_INSUFFICIENT_FUNDS") "余额不足，已跳过" else errCode,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.danger,
                                )
                            }
                            Row(
                                modifier = Modifier.horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                if (!run.executionConversationId.isNullOrBlank()) {
                                    TaskActionChip("查看执行", enabled = true) {
                                        onOpenConversation(run.executionConversationId!!, run.assistantMessageId)
                                    }
                                }
                                if (run.deliveryStatus == "delivered" && !run.destinationConversationId.isNullOrBlank()) {
                                    TaskActionChip("查看报告", enabled = true) {
                                        onOpenConversation(run.destinationConversationId!!, run.assistantMessageId)
                                    }
                                }
                                if (run.status in setOf("queued", "ready", "running")) {
                                    TaskActionChip("取消运行", enabled = !working) { onCancelRun(run.id) }
                                }
                                if (run.status in setOf("failed", "skipped", "cancelled")) {
                                    TaskActionChip("重跑", enabled = !working) { onRetryRun(run.id) }
                                }
                                if (run.deliveryStatus == "failed") {
                                    TaskActionChip("重试交付", enabled = !working) { onRedeliverRun(run.id) }
                                }
                            }
                        }
                    }
                    if (hasMoreRuns) {
                        PaSecondaryButton(
                            text = "加载更早的记录",
                            onClick = onLoadOlderRuns,
                            enabled = !working,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }
        }
    }
}

data class InConversationTaskContext(
    val conversationId: String,
    val title: String,
    val initialDescription: String,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ScheduledTaskFormSheet(
    editingTask: ScheduledTask?,
    conversationContext: InConversationTaskContext?,
    models: List<ChatModel>,
    preferredModelId: String,
    tasksRepository: ScheduledTasksRepository,
    onSaved: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var draft by remember(editingTask?.id, conversationContext?.conversationId) {
        mutableStateOf(ScheduleTimeHelper.draftFromTask(preferredModelId, editingTask))
    }
    val creationKey = remember(editingTask?.id, conversationContext?.conversationId) {
        tasksRepository.nextKey()
    }
    var description by remember(editingTask?.id, conversationContext?.conversationId) {
        mutableStateOf(conversationContext?.initialDescription.orEmpty())
    }
    var clarification by remember { mutableStateOf<String?>(null) }
    var previewTimes by remember { mutableStateOf<List<String>?>(null) }
    var working by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    ModalBottomSheet(
        onDismissRequest = { if (!working) onDismiss() },
        sheetState = sheetState,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = if (editingTask != null) "编辑任务" else "新建定时任务",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                IconButton(onClick = { if (!working) onDismiss() }, enabled = !working) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (editingTask == null) {
                    Text(
                        text = if (conversationContext != null) {
                            "执行对话 · ${conversationContext.title}"
                        } else {
                            "首次运行时创建对话。"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        PaTextField(
                            label = "用一句话起草",
                            value = description,
                            onValueChange = {
                                description = it
                                clarification = null
                            },
                            placeholder = "每天早上 8 点，整理 AI 新闻",
                            enabled = !working,
                        )
                        PaSecondaryButton(
                            text = "生成草稿",
                            onClick = {
                                if (working || description.trim().isEmpty()) return@PaSecondaryButton
                                scope.launch {
                                    working = true
                                    error = null
                                    clarification = null
                                    tasksRepository.draftTask(description.trim(), draft.timeZone)
                                        .onSuccess { res ->
                                            if (!res.clarification.isNullOrBlank()) {
                                                clarification = res.clarification
                                            } else if (res.schedule != null) {
                                                val synth = ScheduledTask(
                                                    id = "",
                                                    name = res.name ?: draft.name,
                                                    instruction = res.instruction ?: draft.instruction,
                                                    modelId = draft.modelId.ifBlank { preferredModelId },
                                                    schedule = res.schedule!!,
                                                )
                                                draft = ScheduleTimeHelper.draftFromTask(draft.modelId.ifBlank { preferredModelId }, synth)
                                                previewTimes = null
                                            }
                                        }
                                        .onFailure { error = it.message ?: "生成草稿失败。" }
                                    working = false
                                }
                            },
                            enabled = !working && description.trim().isNotEmpty(),
                        )
                        clarification?.let { PaBanner(text = it, tone = BannerTone.Notice) }
                    }
                }

                PaTextField(
                    label = "任务名称",
                    value = draft.name,
                    onValueChange = { if (it.length <= 120) draft = draft.copy(name = it) },
                    enabled = !working,
                )
                PaTextField(
                    label = "任务说明",
                    value = draft.instruction,
                    onValueChange = { draft = draft.copy(instruction = it) },
                    singleLine = false,
                    enabled = !working,
                )

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(text = "模型", style = MaterialTheme.typography.labelMedium, color = colors.secondary)
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        models.forEach { m ->
                            val selected = m.id == (draft.modelId.ifBlank { preferredModelId })
                            FormPill(
                                label = m.name,
                                selected = selected,
                                enabled = !working,
                                onClick = { draft = draft.copy(modelId = m.id) },
                            )
                        }
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(text = "执行周期", style = MaterialTheme.typography.labelMedium, color = colors.secondary)
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        listOf(
                            "calendar" to "日历周期",
                            "interval" to "固定间隔",
                            "once" to "一次",
                            "cron" to "Cron 表达式",
                        ).forEach { (id, label) ->
                            FormPill(
                                label = label,
                                selected = draft.type == id,
                                enabled = !working,
                                onClick = {
                                    draft = draft.copy(type = id)
                                    previewTimes = null
                                },
                            )
                        }
                    }
                }

                PaTextField(
                    label = "时区",
                    value = draft.timeZone,
                    onValueChange = {
                        draft = draft.copy(timeZone = it)
                        previewTimes = null
                    },
                    enabled = !working,
                )

                when (draft.type) {
                    "once" -> PaTextField(
                        label = "执行时间（YYYY-MM-DDTHH:mm）",
                        value = draft.runAtLocal,
                        onValueChange = {
                            draft = draft.copy(runAtLocal = it)
                            previewTimes = null
                        },
                        placeholder = "2026-04-10T08:00",
                        enabled = !working,
                    )
                    "cron" -> PaTextField(
                        label = "五段 Cron 表达式",
                        value = draft.expression,
                        onValueChange = {
                            draft = draft.copy(expression = it)
                            previewTimes = null
                        },
                        placeholder = "0 8 * * *",
                        enabled = !working,
                    )
                    "interval" -> {
                        PaTextField(
                            label = "开始时间（YYYY-MM-DDTHH:mm）",
                            value = draft.anchorAtLocal,
                            onValueChange = {
                                draft = draft.copy(anchorAtLocal = it)
                                previewTimes = null
                            },
                            enabled = !working,
                        )
                        PaTextField(
                            label = "间隔（分钟，5 - 527040）",
                            value = draft.intervalMinutes,
                            onValueChange = { next ->
                                if (next.all { it.isDigit() }) {
                                    draft = draft.copy(intervalMinutes = next)
                                    previewTimes = null
                                }
                            },
                            enabled = !working,
                        )
                    }
                    "calendar" -> {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(text = "重复周期", style = MaterialTheme.typography.labelMedium, color = colors.secondary)
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                listOf("daily" to "每天", "weekly" to "每周", "monthly" to "每月").forEach { (freq, label) ->
                                    FormPill(
                                        label = label,
                                        selected = draft.frequency == freq,
                                        enabled = !working,
                                        onClick = {
                                            draft = draft.copy(
                                                frequency = freq,
                                                times = draft.times.map { slot ->
                                                    val d = slot.day ?: 1
                                                    slot.copy(day = if (freq == "weekly") d.coerceIn(1, 7) else d.coerceIn(1, 31))
                                                },
                                            )
                                            previewTimes = null
                                        },
                                    )
                                }
                            }

                            draft.times.forEachIndexed { idx, slot ->
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.Bottom,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    if (draft.frequency != "daily") {
                                        val maxDay = if (draft.frequency == "weekly") 7 else 31
                                        val label = if (draft.frequency == "weekly") {
                                            "星期（1-7，${WEEKDAY_LABELS.getOrElse((slot.day ?: 1) - 1) { "" }}）"
                                        } else {
                                            "每月日期（1-31）"
                                        }
                                        PaTextField(
                                            label = label,
                                            value = (slot.day ?: 1).toString(),
                                            onValueChange = { raw ->
                                                val parsed = raw.toIntOrNull()?.coerceIn(1, maxDay)
                                                if (parsed != null || raw.isEmpty()) {
                                                    draft = draft.copy(
                                                        times = draft.times.mapIndexed { i, item ->
                                                            if (i == idx) item.copy(day = parsed ?: 1) else item
                                                        },
                                                    )
                                                    previewTimes = null
                                                }
                                            },
                                            enabled = !working,
                                            modifier = Modifier.weight(1f),
                                        )
                                    }
                                    PaTextField(
                                        label = "时间（HH:mm）",
                                        value = slot.time,
                                        onValueChange = { next ->
                                            draft = draft.copy(
                                                times = draft.times.mapIndexed { i, item ->
                                                    if (i == idx) item.copy(time = next) else item
                                                },
                                            )
                                            previewTimes = null
                                        },
                                        placeholder = "08:00",
                                        enabled = !working,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (draft.times.size > 1) {
                                        IconButton(
                                            onClick = {
                                                draft = draft.copy(times = draft.times.filterIndexed { i, _ -> i != idx })
                                                previewTimes = null
                                            },
                                            enabled = !working,
                                        ) {
                                            Icon(
                                                imageVector = Icons.Outlined.Close,
                                                contentDescription = "移除时间点",
                                                tint = colors.secondary,
                                                modifier = Modifier.size(16.dp),
                                            )
                                        }
                                    }
                                }
                            }

                            if (draft.frequency == "monthly" && draft.times.any { (it.day ?: 0) > 28 }) {
                                Text(
                                    text = "当月没有所选日期时，跳过该时间点。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.secondary,
                                )
                            }

                            if (draft.times.size < 48) {
                                Row(
                                    modifier = Modifier
                                        .clip(PaShapeTokens.control)
                                        .background(colors.rail)
                                        .border(1.dp, colors.divider, PaShapeTokens.control)
                                        .clickable(enabled = !working) {
                                            val lastDay = draft.times.lastOrNull()?.day ?: 1
                                            draft = draft.copy(times = draft.times + ScheduleCalendarTime(day = lastDay, time = "08:00"))
                                        }
                                        .padding(horizontal = 10.dp, vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Icon(imageVector = Icons.Outlined.Add, contentDescription = null, tint = colors.ink, modifier = Modifier.size(15.dp))
                                    Text(text = "添加时间点", style = MaterialTheme.typography.labelMedium, color = colors.ink)
                                }
                            }
                        }
                    }
                }

                previewTimes?.let { times ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = "未来执行时间",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                        )
                        if (times.isEmpty()) {
                            Text(text = "没有未来的执行时间。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                        } else {
                            times.forEach { t ->
                                Text(
                                    text = "• ${ScheduleTimeHelper.formatDisplay(t, draft.timeZone)}",
                                    style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                    color = colors.secondary,
                                )
                            }
                        }
                    }
                }
            }

            error?.let { PaBanner(text = it, tone = BannerTone.Error) }

            HorizontalDivider(color = colors.divider)

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PaSecondaryButton(
                    text = "预览时间",
                    onClick = {
                        if (working) return@PaSecondaryButton
                        scope.launch {
                            working = true
                            error = null
                            runCatching { ScheduleTimeHelper.buildSchedule(draft) }
                                .onSuccess { schedule ->
                                    tasksRepository.previewSchedule(schedule)
                                        .onSuccess { previewTimes = it }
                                        .onFailure { error = it.message ?: "无法预览执行时间。" }
                                }
                                .onFailure { error = it.message ?: "调度配置无效。" }
                            working = false
                        }
                    },
                    enabled = !working,
                )
                PaPrimaryButton(
                    text = "保存任务",
                    onClick = {
                        if (working) return@PaPrimaryButton
                        if (draft.name.trim().isEmpty() || draft.instruction.trim().isEmpty()) {
                            error = "请填写任务名称和任务说明。"
                            return@PaPrimaryButton
                        }
                        scope.launch {
                            working = true
                            error = null
                            val scheduleResult = runCatching { ScheduleTimeHelper.buildSchedule(draft) }
                            val schedule = scheduleResult.getOrNull()
                            if (schedule == null) {
                                error = scheduleResult.exceptionOrNull()?.message ?: "调度配置无效。"
                                working = false
                                return@launch
                            }
                            val req = SaveScheduledTaskRequest(
                                name = draft.name.trim(),
                                instruction = draft.instruction.trim(),
                                modelId = draft.modelId.ifBlank { preferredModelId },
                                schedule = schedule,
                                revision = editingTask?.revision,
                            )
                            val saveResult = if (editingTask != null) {
                                tasksRepository.updateTask(editingTask.id, creationKey, req)
                            } else {
                                tasksRepository.createTask(creationKey, conversationContext?.conversationId, req)
                            }
                            saveResult
                                .onSuccess { onSaved() }
                                .onFailure { error = it.message ?: "保存任务失败，请重试。" }
                            working = false
                        }
                    },
                    enabled = !working,
                    loading = working,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun FormPill(
    label: String,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Box(
        modifier = Modifier
            .clip(PaShapeTokens.pill)
            .background(if (selected) colors.accent else colors.rail)
            .border(1.dp, if (selected) colors.accent else colors.controlBorder, PaShapeTokens.pill)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 6.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = if (selected) colors.onAccent else colors.ink,
        )
    }
}

@Composable
private fun TaskActionChip(
    label: String,
    danger: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Box(
        modifier = Modifier
            .clip(PaShapeTokens.xs)
            .background(colors.surface)
            .border(1.dp, colors.divider, PaShapeTokens.xs)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 5.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            color = when {
                !enabled -> colors.secondary.copy(alpha = 0.45f)
                danger -> colors.danger
                else -> colors.ink
            },
        )
    }
}
