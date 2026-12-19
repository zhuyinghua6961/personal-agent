package com.personalagent.feature.profile

import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Cable
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.personalagent.core.designsystem.components.BannerTone
import com.personalagent.core.designsystem.components.PaBanner
import com.personalagent.core.designsystem.components.PaConfirmDialog
import com.personalagent.core.designsystem.components.PaPasswordField
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.MAX_MCP_SELECTED_TOOLS
import com.personalagent.core.model.McpConnection
import com.personalagent.core.model.McpSettings
import com.personalagent.core.model.SaveMcpConnectionRequest
import com.personalagent.core.model.TestMcpConnectionRequest
import com.personalagent.core.model.TestMcpConnectionResponse
import com.personalagent.core.model.mcpErrorMessage
import com.personalagent.core.network.McpRepository
import kotlinx.coroutines.launch
import java.util.Locale

@Composable
fun McpConnectionsScreen(
    mcpRepository: McpRepository,
    initialTargetConnectionId: String? = null,
    onSettingsChanged: (McpSettings) -> Unit,
    onToast: (String) -> Unit,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()

    var settings by remember { mutableStateOf<McpSettings?>(null) }
    var editing by remember { mutableStateOf<McpConnection?>(null) }
    var draftConnection by remember { mutableStateOf<McpConnection?>(null) }
    var name by remember { mutableStateOf("") }
    var endpoint by remember { mutableStateOf("") }
    var template by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var removeToken by remember { mutableStateOf(false) }
    var automatic by remember { mutableStateOf(false) }
    var candidate by remember { mutableStateOf<TestMcpConnectionResponse?>(null) }
    var selectedTools by remember { mutableStateOf<Set<String>>(emptySet()) }
    var toolQuery by remember { mutableStateOf("") }
    var confirmDelete by remember { mutableStateOf(false) }
    var busyLabel by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var consumedTargetId by remember { mutableStateOf<String?>(null) }

    fun enterEdit(connection: McpConnection) {
        draftConnection = connection
        editing = connection
        name = connection.name
        endpoint = connection.endpoint
        template = connection.template.orEmpty()
        token = ""
        removeToken = false
        automatic = connection.automatic
        selectedTools = connection.tools.map { it.name }.toSet()
        candidate = null
        toolQuery = ""
        confirmDelete = false
        error = null
        notice = null
    }

    fun returnToList() {
        draftConnection = null
        editing = null
        candidate = null
        token = ""
        removeToken = false
        toolQuery = ""
        confirmDelete = false
        error = null
    }

    fun invalidateCandidate() {
        candidate = null
        notice = null
    }

    suspend fun reloadSettings(targetIdToOpen: String? = null): McpSettings? {
        val loaded = mcpRepository.listConnections()
            .onSuccess { next ->
                settings = next
                onSettingsChanged(next)
            }
            .onFailure { failure ->
                error = failure.message ?: "无法加载 MCP 连接，请重试。"
            }
            .getOrNull()
        if (loaded != null && !targetIdToOpen.isNullOrBlank()) {
            val match = loaded.items.firstOrNull { it.id == targetIdToOpen && it.isConfigured }
            if (match != null) {
                consumedTargetId = targetIdToOpen
                enterEdit(match)
            }
        }
        return loaded
    }

    fun runAction(label: String, block: suspend () -> Unit) {
        if (busyLabel != null) return
        scope.launch {
            busyLabel = label
            error = null
            notice = null
            try {
                block()
            } finally {
                busyLabel = null
            }
        }
    }

    LaunchedEffect(Unit) {
        busyLabel = "加载"
        error = null
        reloadSettings(targetIdToOpen = initialTargetConnectionId)
        busyLabel = null
    }

    LaunchedEffect(initialTargetConnectionId, settings) {
        val target = initialTargetConnectionId
        val currentSettings = settings
        if (!target.isNullOrBlank() && target != consumedTargetId && currentSettings != null) {
            val match = currentSettings.items.firstOrNull { it.id == target && it.isConfigured }
            if (match != null) {
                consumedTargetId = target
                enterEdit(match)
            }
        }
    }

    BackHandler(enabled = editing != null || busyLabel != null) {
        if (busyLabel != null) return@BackHandler
        returnToList()
    }

    fun handleTestConnection() {
        val current = editing ?: return
        val trimmedName = name.trim()
        val trimmedEndpoint = endpoint.trim()
        if (trimmedName.isEmpty()) {
            error = "请填写连接名称。"
            return
        }
        if (trimmedName.contains('\n') || trimmedName.contains('\r')) {
            error = "连接名称不能包含换行符。"
            return
        }
        if (template.isEmpty() && trimmedEndpoint.isEmpty()) {
            error = "请填写 MCP 服务 HTTPS 地址。"
            return
        }
        if (template == "github" && !current.hasToken && token.isEmpty()) {
            error = "请输入 GitHub 访问令牌。"
            return
        }
        runAction("测试连接") {
            var active = draftConnection ?: current
            if (active.id.isBlank()) {
                val created = mcpRepository.createConnection()
                    .onFailure { failure ->
                        error = failure.message ?: "创建 MCP 连接失败，请重试。"
                    }
                    .getOrNull() ?: return@runAction
                active = active.copy(id = created.id, revision = created.revision)
                draftConnection = active
                editing = active
            }
            val tokenPayload: String? = when {
                removeToken -> ""
                token.isNotEmpty() -> token
                else -> null
            }
            val testResult = mcpRepository.testConnection(
                connectionId = active.id,
                request = TestMcpConnectionRequest(
                    name = trimmedName,
                    endpoint = if (template.isNotEmpty()) "" else trimmedEndpoint,
                    template = template,
                    revision = active.revision,
                    token = tokenPayload,
                ),
            )
            testResult
                .onSuccess { discovered ->
                    candidate = discovered
                    val discoveredNames = discovered.tools.map { it.name }.toSet()
                    selectedTools = selectedTools.filter { it in discoveredNames }.toSet()
                    notice = if (discovered.tools.isNotEmpty()) {
                        "连接测试通过，发现 ${discovered.tools.size} 个可用工具。"
                    } else {
                        "服务没有返回可用工具。"
                    }
                }
                .onFailure { failure ->
                    error = failure.message ?: "连接测试失败，请检查地址或凭证后重试。"
                    if (failure is ApiException && failure.code == "MCP_CONNECTION_CHANGED") {
                        val latest = reloadSettings()
                        latest?.items?.firstOrNull { it.id == active.id }?.let { refreshed ->
                            draftConnection = refreshed
                            editing = refreshed
                            candidate = null
                        }
                    }
                }
        }
    }

    fun handleSaveConnection() {
        val current = draftConnection ?: editing ?: return
        val currentCandidate = candidate
        if (currentCandidate != null && selectedTools.isEmpty()) {
            error = "请至少勾选 1 个工具后再保存。"
            return
        }
        runAction("保存") {
            val request = if (currentCandidate != null) {
                SaveMcpConnectionRequest(
                    revision = current.revision,
                    candidateId = currentCandidate.candidateId,
                    tools = currentCandidate.tools.map { it.name }.filter { it in selectedTools },
                    automatic = automatic,
                )
            } else {
                SaveMcpConnectionRequest(
                    revision = current.revision,
                    automatic = automatic,
                )
            }
            mcpRepository.saveConnection(current.id, request)
                .onSuccess {
                    returnToList()
                    reloadSettings()
                    onToast("MCP 连接已保存")
                }
                .onFailure { failure ->
                    error = failure.message ?: "保存 MCP 连接失败，请重试。"
                    if (failure is ApiException && failure.code == "MCP_CONNECTION_CHANGED") {
                        val latest = reloadSettings()
                        latest?.items?.firstOrNull { it.id == current.id }?.let { refreshed ->
                            draftConnection = refreshed
                            editing = refreshed
                            candidate = null
                        }
                    }
                }
        }
    }

    fun handleToggleEnabled() {
        val current = draftConnection ?: editing ?: return
        val nextEnabled = !current.enabled
        runAction(if (nextEnabled) "启用" else "停用") {
            mcpRepository.saveConnection(
                connectionId = current.id,
                request = SaveMcpConnectionRequest(
                    revision = current.revision,
                    enabled = nextEnabled,
                ),
            ).onSuccess {
                returnToList()
                reloadSettings()
                onToast(if (nextEnabled) "已启用连接" else "已停用连接")
            }.onFailure { failure ->
                error = failure.message ?: "更新状态失败，请重试。"
                if (failure is ApiException && failure.code == "MCP_CONNECTION_CHANGED") {
                    val latest = reloadSettings()
                    latest?.items?.firstOrNull { it.id == current.id }?.let { refreshed ->
                        draftConnection = refreshed
                        editing = refreshed
                    }
                }
            }
        }
    }

    fun handleDeleteConnection() {
        val current = draftConnection ?: editing ?: return
        confirmDelete = false
        runAction("删除") {
            mcpRepository.deleteConnection(current.id)
                .onSuccess {
                    returnToList()
                    reloadSettings()
                    onToast("已删除 MCP 连接")
                }
                .onFailure { failure ->
                    error = failure.message ?: "删除连接失败，请重试。"
                }
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(
                onClick = {
                    if (busyLabel != null) return@IconButton
                    if (editing != null) returnToList() else onBack()
                },
                enabled = busyLabel == null,
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = if (editing != null) "返回连接列表" else "返回",
                    tint = if (busyLabel == null) colors.ink else colors.secondary,
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = when {
                    editing == null -> "MCP 连接"
                    editing!!.isConfigured -> "配置 MCP 连接"
                    else -> "添加 MCP 连接"
                },
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            if (editing == null) {
                IconButton(
                    onClick = { runAction("加载") { reloadSettings() } },
                    enabled = busyLabel == null,
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Refresh,
                        contentDescription = "刷新连接列表",
                        tint = if (busyLabel == null) colors.ink else colors.secondary,
                        modifier = Modifier.size(19.dp),
                    )
                }
            }
        }
        HorizontalDivider(color = colors.divider)

        val currentEditing = editing
        if (currentEditing == null) {
            McpConnectionListContent(
                settings = settings,
                busyLabel = busyLabel,
                error = error,
                notice = notice,
                onRetryLoad = { runAction("加载") { reloadSettings() } },
                onAddConnection = {
                    enterEdit(
                        McpConnection(
                            id = "",
                            revision = 0L,
                            name = "",
                            endpoint = "",
                            template = null,
                            enabled = false,
                            automatic = false,
                            hasToken = false,
                            tools = emptyList(),
                        ),
                    )
                },
                onEditConnection = ::enterEdit,
                modifier = Modifier.weight(1f),
            )
        } else {
            val activeConn = draftConnection ?: currentEditing
            val canSave = busyLabel == null && (
                (candidate != null && selectedTools.isNotEmpty()) ||
                    (candidate == null && activeConn.isConfigured && automatic != activeConn.automatic)
                )
            McpConnectionFormContent(
                editing = activeConn,
                githubTemplateAvailable = settings?.github == true,
                template = template,
                name = name,
                endpoint = endpoint,
                token = token,
                removeToken = removeToken,
                automatic = automatic,
                candidate = candidate,
                selectedTools = selectedTools,
                toolQuery = toolQuery,
                busyLabel = busyLabel,
                error = error,
                notice = notice,
                canSave = canSave,
                onSelectTemplate = { next ->
                    template = next
                    if (next == "github" && name.isBlank()) {
                        name = "GitHub"
                    }
                    if (next.isNotEmpty()) {
                        removeToken = false
                    }
                    invalidateCandidate()
                },
                onNameChange = { next ->
                    if (next.length <= 64) {
                        name = next
                        invalidateCandidate()
                    }
                },
                onEndpointChange = { next ->
                    if (next.length <= 2048) {
                        endpoint = next
                        invalidateCandidate()
                    }
                },
                onTokenChange = { next ->
                    if (next.length <= 4096) {
                        token = next
                        invalidateCandidate()
                    }
                },
                onRemoveTokenChange = { checked ->
                    removeToken = checked
                    if (checked) token = ""
                    invalidateCandidate()
                },
                onAutomaticChange = { checked ->
                    automatic = checked
                },
                onToolQueryChange = { toolQuery = it },
                onToggleTool = { toolName ->
                    selectedTools = if (toolName in selectedTools) {
                        selectedTools - toolName
                    } else if (selectedTools.size < MAX_MCP_SELECTED_TOOLS) {
                        selectedTools + toolName
                    } else {
                        selectedTools
                    }
                },
                onTest = ::handleTestConnection,
                onSave = ::handleSaveConnection,
                onToggleEnabled = ::handleToggleEnabled,
                onRequestDelete = { confirmDelete = true },
                modifier = Modifier.weight(1f),
            )
        }
    }

    if (confirmDelete && editing != null) {
        PaConfirmDialog(
            title = "删除 MCP 连接",
            message = "删除「${editing!!.name}」并撤销后续调用权限？已保存的凭证和待确认计划将同时清除。",
            confirmLabel = "确认删除",
            danger = true,
            busy = busyLabel != null,
            onConfirm = ::handleDeleteConnection,
            onDismiss = { confirmDelete = false },
        )
    }
}

@Composable
private fun McpConnectionListContent(
    settings: McpSettings?,
    busyLabel: String?,
    error: String?,
    notice: String?,
    onRetryLoad: () -> Unit,
    onAddConnection: () -> Unit,
    onEditConnection: (McpConnection) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val configuredItems = remember(settings) {
        settings?.items.orEmpty().filter { it.isConfigured }
    }

    LazyColumn(
        modifier = modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (!error.isNullOrBlank()) {
            item(key = "mcp-error") {
                PaBanner(text = error, tone = BannerTone.Error)
            }
        }
        if (!notice.isNullOrBlank()) {
            item(key = "mcp-notice") {
                PaBanner(text = notice, tone = BannerTone.Notice)
            }
        }
        if (busyLabel != null && settings == null) {
            item(key = "mcp-loading") {
                Row(
                    modifier = Modifier.padding(vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                    Text(
                        text = "正在加载 MCP 连接…",
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.secondary,
                    )
                }
            }
        } else if (settings == null) {
            item(key = "mcp-retry") {
                PaSecondaryButton(
                    text = "重试加载",
                    onClick = onRetryLoad,
                    enabled = busyLabel == null,
                )
            }
        } else if (!settings.available) {
            item(key = "mcp-unavailable") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.panel)
                        .background(colors.rail)
                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "当前部署尚未启用 MCP 连接。",
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = colors.ink,
                    )
                    Text(
                        text = "请联系站点管理员配置 MCP 密钥后使用。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
            }
        } else {
            item(key = "mcp-intro") {
                Text(
                    text = "连接外部 MCP 服务后，可在对话输入框中按轮次选择自动匹配、手动指定或关闭。自定义服务调用前均需你本次确认。",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }

            if (configuredItems.isEmpty()) {
                item(key = "mcp-empty") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(18.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Cable,
                            contentDescription = null,
                            tint = colors.secondary,
                            modifier = Modifier.size(28.dp),
                        )
                        Text(
                            text = "暂无 MCP 连接",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                        )
                        Text(
                            text = if (settings.github) {
                                "可添加 GitHub 只读模板或自建 HTTPS MCP 服务。"
                            } else {
                                "可添加自建 HTTPS MCP 服务（支持 Streamable HTTP）。"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.secondary,
                        )
                    }
                }
            } else {
                items(configuredItems, key = { it.id }) { connection ->
                    McpConnectionRowCard(
                        connection = connection,
                        enabled = busyLabel == null,
                        onClick = { onEditConnection(connection) },
                    )
                }
            }

            item(key = "mcp-add") {
                PaPrimaryButton(
                    text = "添加连接",
                    onClick = onAddConnection,
                    enabled = busyLabel == null,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        item(key = "mcp-list-bottom") { Spacer(modifier = Modifier.height(16.dp)) }
    }
}

@Composable
private fun McpConnectionRowCard(
    connection: McpConnection,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val colors = PaTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = connection.name,
                    style = MaterialTheme.typography.bodyLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Box(
                    modifier = Modifier
                        .clip(PaShapeTokens.pill)
                        .background(if (connection.enabled) colors.successSurface else colors.surface)
                        .border(
                            1.dp,
                            if (connection.enabled) colors.success.copy(alpha = 0.25f) else colors.divider,
                            PaShapeTokens.pill,
                        )
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = if (connection.enabled) "已启用" else "已停用",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (connection.enabled) colors.success else colors.secondary,
                    )
                }
            }
            val meta = buildString {
                append(if (connection.template == "github") "GitHub 模板" else "自定义服务")
                append(" · ")
                append("${connection.tools.size} 个工具")
                if (connection.automatic) append(" · 自动匹配")
            }
            Text(
                text = meta,
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
            )
            if (!connection.testError.isNullOrBlank()) {
                Text(
                    text = "最近测试异常：${mcpErrorMessage(connection.testError!!)}",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.danger,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Icon(
            imageVector = Icons.Outlined.ChevronRight,
            contentDescription = "配置 ${connection.name}",
            tint = colors.secondary,
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun McpConnectionFormContent(
    editing: McpConnection,
    githubTemplateAvailable: Boolean,
    template: String,
    name: String,
    endpoint: String,
    token: String,
    removeToken: Boolean,
    automatic: Boolean,
    candidate: TestMcpConnectionResponse?,
    selectedTools: Set<String>,
    toolQuery: String,
    busyLabel: String?,
    error: String?,
    notice: String?,
    canSave: Boolean,
    onSelectTemplate: (String) -> Unit,
    onNameChange: (String) -> Unit,
    onEndpointChange: (String) -> Unit,
    onTokenChange: (String) -> Unit,
    onRemoveTokenChange: (Boolean) -> Unit,
    onAutomaticChange: (Boolean) -> Unit,
    onToolQueryChange: (String) -> Unit,
    onToggleTool: (String) -> Unit,
    onTest: () -> Unit,
    onSave: () -> Unit,
    onToggleEnabled: () -> Unit,
    onRequestDelete: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    val busy = busyLabel != null
    val sourceEditable = !busy && !editing.isConfigured
    val showGithubOption = githubTemplateAvailable || template == "github"

    Column(
        modifier = modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        if (!error.isNullOrBlank()) {
            PaBanner(text = error, tone = BannerTone.Error)
        }
        if (!notice.isNullOrBlank()) {
            PaBanner(text = notice, tone = BannerTone.Notice)
        }
        if (busyLabel != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(15.dp),
                    strokeWidth = 2.dp,
                    color = colors.ink,
                )
                Text(
                    text = "正在${busyLabel}…",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                text = "来源",
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                SourceOptionChip(
                    label = "自定义服务",
                    selected = template.isEmpty(),
                    enabled = sourceEditable,
                    onClick = { onSelectTemplate("") },
                    modifier = Modifier.weight(1f),
                )
                if (showGithubOption) {
                    SourceOptionChip(
                        label = "GitHub 模板",
                        selected = template == "github",
                        enabled = sourceEditable,
                        onClick = { onSelectTemplate("github") },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
            if (template == "github") {
                Text(
                    text = "使用官方 GitHub 只读 MCP 地址，仅开放平台审核过的只读工具。",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
        }

        PaTextField(
            label = "连接名称",
            value = name,
            onValueChange = onNameChange,
            placeholder = if (template == "github") "GitHub" else "例如：订单中心",
            enabled = !busy,
        )

        if (template.isEmpty()) {
            PaTextField(
                label = "MCP 地址",
                value = endpoint,
                onValueChange = onEndpointChange,
                placeholder = "https://example.com/mcp",
                supportingText = "仅支持公网 HTTPS 地址（不含查询参数或自定义端口）。",
                enabled = !busy,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            )
        }

        PaPasswordField(
            label = if (template == "github") "GitHub 访问令牌" else "Bearer Token",
            value = token,
            onValueChange = onTokenChange,
            placeholder = when {
                editing.hasToken -> "已配置，填写新值可替换"
                template == "github" -> "输入访问令牌（PAT）"
                else -> "可选"
            },
            supportingText = if (editing.hasToken && !removeToken) "服务端不回读已保存的凭证，留空可沿用原凭证。" else null,
            enabled = !busy && !removeToken,
        )

        if (template.isEmpty() && editing.hasToken) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .clickable(enabled = !busy) { onRemoveTokenChange(!removeToken) }
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Checkbox(
                    checked = removeToken,
                    onCheckedChange = null,
                    enabled = !busy,
                    colors = CheckboxDefaults.colors(
                        checkedColor = colors.accent,
                        uncheckedColor = colors.secondary,
                        checkmarkColor = colors.onAccent,
                    ),
                )
                Text(
                    text = "清除已保存的凭证",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.ink,
                )
            }
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PaShapeTokens.panel)
                .background(colors.rail)
                .border(1.dp, colors.divider, PaShapeTokens.panel)
                .clickable(enabled = !busy) { onAutomaticChange(!automatic) }
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = "允许聊天自动匹配",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = colors.ink,
                )
                Text(
                    text = "自动模式下可将已勾选工具纳入候选；自定义工具调用前仍需逐次确认。",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
            Switch(
                checked = automatic,
                onCheckedChange = { onAutomaticChange(it) },
                enabled = !busy,
                colors = SwitchDefaults.colors(
                    checkedThumbColor = colors.onAccent,
                    checkedTrackColor = colors.accent,
                ),
            )
        }

        PaSecondaryButton(
            text = if (busyLabel == "测试连接") "正在测试并发现工具…" else "测试并发现工具",
            onClick = onTest,
            enabled = !busy,
            modifier = Modifier.fillMaxWidth(),
        )

        if (candidate != null && candidate.tools.isNotEmpty()) {
            val filteredTools = remember(candidate.tools, toolQuery) {
                val q = toolQuery.trim().lowercase(Locale.ROOT)
                if (q.isEmpty()) candidate.tools
                else candidate.tools.filter { tool ->
                    tool.title.lowercase(Locale.ROOT).contains(q) ||
                        tool.name.lowercase(Locale.ROOT).contains(q) ||
                        tool.description.orEmpty().lowercase(Locale.ROOT).contains(q)
                }
            }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.panel)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.panel)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "可用工具（已选 ${selectedTools.size} / $MAX_MCP_SELECTED_TOOLS）",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.ink,
                )
                if (candidate.tools.size > 8) {
                    PaTextField(
                        label = "",
                        value = toolQuery,
                        onValueChange = onToolQueryChange,
                        placeholder = "筛选工具名称或说明…",
                        enabled = !busy,
                    )
                }
                if (filteredTools.isEmpty()) {
                    Text(
                        text = "没有匹配的工具。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                } else {
                    filteredTools.forEach { tool ->
                        val checked = tool.name in selectedTools
                        val selectable = !busy && (checked || selectedTools.size < MAX_MCP_SELECTED_TOOLS)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(PaShapeTokens.control)
                                .background(if (checked) colors.surface else colors.rail)
                                .border(
                                    1.dp,
                                    if (checked) colors.controlBorder else colors.divider,
                                    PaShapeTokens.control,
                                )
                                .clickable(enabled = selectable) { onToggleTool(tool.name) }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Checkbox(
                                checked = checked,
                                onCheckedChange = null,
                                enabled = selectable,
                                colors = CheckboxDefaults.colors(
                                    checkedColor = colors.accent,
                                    uncheckedColor = colors.secondary,
                                    checkmarkColor = colors.onAccent,
                                ),
                            )
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = tool.title.ifBlank { tool.name },
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = if (selectable) colors.ink else colors.secondary,
                                )
                                if (!tool.description.isNullOrBlank()) {
                                    Text(
                                        text = tool.description!!,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.secondary,
                                        maxLines = 3,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        } else if (editing.isConfigured && editing.tools.isNotEmpty() && candidate == null) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.panel)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.panel)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "当前已授权工具（${editing.tools.size} 个）",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.ink,
                )
                editing.tools.forEach { tool ->
                    Text(
                        text = "• ${tool.title.ifBlank { tool.name }}",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.ink,
                    )
                }
                Text(
                    text = "如需刷新目录或增减工具，请点击上方「测试并发现工具」。",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
        }

        PaPrimaryButton(
            text = if (busyLabel == "保存") "正在保存…" else "保存",
            onClick = onSave,
            enabled = canSave,
            loading = busyLabel == "保存",
            modifier = Modifier.fillMaxWidth(),
        )

        if (editing.isConfigured) {
            HorizontalDivider(color = colors.divider)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                PaSecondaryButton(
                    text = if (editing.enabled) "停用连接" else "启用连接",
                    onClick = onToggleEnabled,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .clip(PaShapeTokens.control)
                        .background(colors.dangerSurface)
                        .border(1.dp, colors.danger.copy(alpha = 0.3f), PaShapeTokens.control)
                        .clickable(enabled = !busy, onClick = onRequestDelete)
                        .padding(vertical = 11.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "删除连接",
                        style = MaterialTheme.typography.labelLarge,
                        color = if (busy) colors.secondary else colors.danger,
                    )
                }
            }
        }

        Spacer(modifier = Modifier.height(16.dp))
    }
}

@Composable
private fun SourceOptionChip(
    label: String,
    selected: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = PaTheme.colors
    Row(
        modifier = modifier
            .clip(PaShapeTokens.control)
            .background(if (selected) colors.accentSoft else colors.rail)
            .border(
                width = 1.dp,
                color = if (selected) colors.controlBorderStrong else colors.divider,
                shape = PaShapeTokens.control,
            )
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        if (selected) {
            Icon(
                imageVector = Icons.Outlined.Check,
                contentDescription = null,
                tint = if (enabled) colors.ink else colors.secondary,
                modifier = Modifier
                    .padding(end = 6.dp)
                    .size(15.dp),
            )
        }
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge,
            color = if (enabled) colors.ink else colors.secondary,
        )
    }
}
