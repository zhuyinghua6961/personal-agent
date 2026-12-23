package com.personalagent.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.CloudProject
import com.personalagent.core.model.ConversationSummary
import com.personalagent.core.model.ProjectMemory
import com.personalagent.core.model.ProjectSource
import kotlinx.coroutines.launch
import java.util.UUID

internal sealed interface ProjectPanel {
    data class Settings(val project: CloudProject?) : ProjectPanel
    data class Move(val conversation: ConversationSummary) : ProjectPanel
    data class Memories(val project: CloudProject) : ProjectPanel
    data class Save(val project: CloudProject, val source: ProjectSource, val content: String) : ProjectPanel
}

@Composable
internal fun CloudProjectDialog(
    panel: ProjectPanel,
    projects: List<CloudProject>,
    revision: Int,
    viewModel: ChatViewModel,
    onOpenSource: (String, String?) -> Unit,
    onClose: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val project = when (panel) {
        is ProjectPanel.Settings -> panel.project
        is ProjectPanel.Memories -> panel.project
        is ProjectPanel.Save -> panel.project
        is ProjectPanel.Move -> null
    }
    val activeProject = projects.firstOrNull { it.id == project?.id } ?: project
    val archived = activeProject?.archived == true
    val listPanel = panel is ProjectPanel.Memories
    var name by remember(panel) { mutableStateOf(project?.name.orEmpty()) }
    var instructions by remember(panel) { mutableStateOf(project?.instructions.orEmpty()) }
    var content by remember(panel) { mutableStateOf((panel as? ProjectPanel.Save)?.content?.take(4000).orEmpty()) }
    var selectedDestination by remember(panel) { mutableStateOf((panel as? ProjectPanel.Move)?.conversation?.projectId) }
    var moveMenuExpanded by remember(panel) { mutableStateOf(false) }
    var memoryEditor by remember(panel) { mutableStateOf<ProjectMemory?>(null) }
    var editing by remember(panel) { mutableStateOf(false) }
    var memoryItems by remember(panel) { mutableStateOf<List<ProjectMemory>?>(null) }
    var loadRetry by remember(panel) { mutableStateOf(0) }
    var working by remember(panel) { mutableStateOf(false) }
    var error by remember(panel) { mutableStateOf<String?>(null) }
    var loadError by remember(panel) { mutableStateOf<String?>(null) }
    var priorCreate by remember(panel) { mutableStateOf<Pair<List<String>, String>?>(null) }

    fun submissionKey(vararg fields: String): String {
        val values = fields.toList()
        priorCreate?.takeIf { it.first == values }?.let { return it.second }
        val key = UUID.randomUUID().toString()
        priorCreate = values to key
        return key
    }

    LaunchedEffect(panel, revision, loadRetry) {
        if (panel is ProjectPanel.Memories) {
            viewModel.projectMemories(panel.project.id)
                .onSuccess { memoryItems = it; loadError = null }
                .onFailure { loadError = it.message ?: "无法加载记忆。" }
        }
    }

    fun run(action: suspend () -> Result<*>, after: () -> Unit = onClose) {
        if (working) return
        working = true
        error = null
        scope.launch {
            action().onSuccess { priorCreate = null; after() }
                .onFailure { error = it.message ?: "项目操作失败，请重试。" }
            working = false
        }
    }

    val title = when (panel) {
        is ProjectPanel.Settings -> if (project == null) "新建项目" else "项目设置"
        is ProjectPanel.Move -> "移动会话"
        is ProjectPanel.Memories -> "项目记忆"
        is ProjectPanel.Save -> "保存为项目记忆"
    }
    val canSubmit = when (panel) {
        is ProjectPanel.Settings -> name.isNotBlank()
        is ProjectPanel.Move -> selectedDestination != panel.conversation.projectId
        is ProjectPanel.Memories -> editing && content.isNotBlank()
        is ProjectPanel.Save -> content.isNotBlank()
    }
    fun submit() {
        when (panel) {
            is ProjectPanel.Settings -> run({
                if (project == null) viewModel.createProject(submissionKey(name, instructions), name, instructions)
                else viewModel.updateProject(project, name, instructions)
            })
            is ProjectPanel.Move -> run({ viewModel.moveConversation(panel.conversation, selectedDestination) })
            is ProjectPanel.Memories -> run(
                { viewModel.saveProjectMemory(panel.project.id, submissionKey(content), content, null, memoryEditor) },
                { editing = false; memoryEditor = null; content = ""; loadRetry++ },
            )
            is ProjectPanel.Save -> run({
                viewModel.saveProjectMemory(panel.project.id, submissionKey(content), content, panel.source, null)
            })
        }
    }

    AlertDialog(
        onDismissRequest = { if (!working) onClose() },
        shape = PaShapeTokens.dialog,
        containerColor = colors.surface,
        titleContentColor = colors.ink,
        title = { Text(title, style = MaterialTheme.typography.titleMedium) },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                when (panel) {
                    is ProjectPanel.Settings -> {
                        PaTextField(label = "项目名称", value = name, enabled = !working && !archived,
                            onValueChange = { if (it.length <= 100) name = it })
                        PaTextField(label = "项目指令", value = instructions, enabled = !working && !archived,
                            singleLine = false, onValueChange = { if (it.length <= 4000) instructions = it })
                        if (project != null) PaSecondaryButton(
                            text = if (archived) "恢复项目" else "归档项目",
                            enabled = !working,
                            onClick = { run({ viewModel.updateProject(activeProject ?: project, archived = !archived) }) },
                        )
                    }
                    is ProjectPanel.Move -> {
                        val nameOfDestination = projects.firstOrNull { it.id == selectedDestination }?.name ?: "独立会话"
                        PaSecondaryButton(text = nameOfDestination, enabled = !working, onClick = { moveMenuExpanded = true })
                        DropdownMenu(expanded = moveMenuExpanded, onDismissRequest = { moveMenuExpanded = false }) {
                            DropdownMenuItem(text = { Text("独立会话") },
                                onClick = { selectedDestination = null; moveMenuExpanded = false })
                            projects.filterNot { it.archived }.forEach { candidate ->
                                DropdownMenuItem(text = { Text(candidate.name) },
                                    onClick = { selectedDestination = candidate.id; moveMenuExpanded = false })
                            }
                        }
                        Text(
                            when {
                                selectedDestination == null -> "移出后，原项目不再自动引用这段会话。"
                                !panel.conversation.projectReferenceEnabled -> "这段会话已关闭项目引用。"
                                else -> "目标项目可引用这段会话的用户原话。"
                            },
                            color = colors.secondary,
                        )
                    }
                    is ProjectPanel.Memories -> {
                        loadError?.let { failure ->
                            Text(failure, color = colors.danger)
                            PaSecondaryButton("重试", onClick = { loadRetry++ })
                        }
                        if (memoryItems == null && loadError == null) Text("正在加载项目记忆…", color = colors.secondary)
                        if (memoryItems?.isEmpty() == true) Text("还没有已保存的记忆。", color = colors.secondary)
                        memoryItems.orEmpty().forEach { memory ->
                            Text(memory.content, color = colors.ink)
                            if (memory.inactive) Text("已停用，来源已移出项目", color = colors.secondary)
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                memory.conversationId?.let { id ->
                                    PaSecondaryButton("来源", enabled = !working, onClick = { onOpenSource(id, memory.messageId) })
                                }
                                if (!archived) {
                                    PaSecondaryButton("编辑", enabled = !working, onClick = {
                                        memoryEditor = memory
                                        content = memory.content
                                        editing = true
                                    })
                                    PaSecondaryButton("删除", enabled = !working, onClick = {
                                        run({ viewModel.deleteProjectMemory(panel.project.id, memory.id) }, {
                                            if (memoryEditor?.id == memory.id) { editing = false; memoryEditor = null }
                                            loadRetry++
                                        })
                                    })
                                }
                            }
                        }
                        if (!archived && !editing) PaSecondaryButton("新增记忆", onClick = {
                            content = ""
                            memoryEditor = null
                            editing = true
                        })
                    }
                    is ProjectPanel.Save -> Unit
                }
                if (panel is ProjectPanel.Save || listPanel && editing) {
                    PaTextField(label = "记忆内容", value = content, enabled = !working, singleLine = false,
                        onValueChange = { if (it.length <= 4000) content = it })
                    if (listPanel) PaSecondaryButton("取消编辑", enabled = !working, onClick = {
                        editing = false
                        memoryEditor = null
                    })
                }
                error?.let { Text(it, color = colors.danger) }
            }
        },
        confirmButton = {
            if (!archived && (!listPanel || editing)) PaPrimaryButton(
                text = if (working) "保存中…" else if (panel is ProjectPanel.Move) "移动" else "保存",
                enabled = !working && canSubmit,
                onClick = ::submit,
            )
        },
        dismissButton = { PaSecondaryButton(if (listPanel) "关闭" else "取消", enabled = !working, onClick = onClose) },
    )
}
