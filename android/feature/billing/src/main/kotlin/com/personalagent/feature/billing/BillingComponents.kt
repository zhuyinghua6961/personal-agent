package com.personalagent.feature.billing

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
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.FilterList
import androidx.compose.material.icons.outlined.Refresh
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
import com.personalagent.core.designsystem.components.PaPrimaryButton
import com.personalagent.core.designsystem.components.PaSecondaryButton
import com.personalagent.core.designsystem.components.PaTextField
import com.personalagent.core.designsystem.theme.PaShapeTokens
import com.personalagent.core.designsystem.theme.PaTheme
import com.personalagent.core.model.ApiException
import com.personalagent.core.model.BillDetail
import com.personalagent.core.model.BillingUpdateEvent
import com.personalagent.core.model.LedgerPage
import com.personalagent.core.model.TurnBillingItem
import com.personalagent.core.model.TurnBillingReport
import com.personalagent.core.model.UsageReport
import com.personalagent.core.model.WalletSnapshot
import com.personalagent.core.network.BillingRepository
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.launch
import java.text.NumberFormat
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.TimeZone

private enum class WalletTab(val label: String) {
    WALLET("钱包"),
    LEDGER("余额流水"),
    USAGE("消耗"),
}

private val LEDGER_KIND_LABELS = mapOf(
    "grant" to "额度发放",
    "redemption" to "兑换到账",
    "deduction" to "额度扣回",
    "expiration" to "额度到期",
    "charge" to "模型消耗",
    "reversal" to "账单冲正",
)

private val CHANNEL_LABELS = mapOf(
    "web" to "网页",
    "qq" to "QQ",
    "scheduled" to "定时任务",
)

private val STATE_LABELS = mapOf(
    "pending" to "待处理",
    "reserved" to "已预留",
    "waiting" to "待结算",
    "charged" to "已结算",
    "waived" to "免单",
)

private val BILL_TIME_FMT: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm:ss").withZone(ZoneId.systemDefault())

private fun formatBillTime(iso: String?): String {
    if (iso.isNullOrBlank()) return ""
    return runCatching { BILL_TIME_FMT.format(Instant.parse(iso)) }
        .recoverCatching { BILL_TIME_FMT.format(OffsetDateTime.parse(iso).toInstant()) }
        .getOrDefault(iso)
}

private fun billStatusLabel(phase: String, state: String): String =
    if (phase == "shadow" && state == "charged") "已试算" else STATE_LABELS[state] ?: state

private fun dateToStartIso(dateStr: String): String? = runCatching {
    LocalDate.parse(dateStr.trim()).atStartOfDay(ZoneId.systemDefault()).toInstant().toString()
}.getOrNull()

private fun dateToExclusiveEndIso(dateStr: String): String? = runCatching {
    LocalDate.parse(dateStr.trim()).plusDays(1).atStartOfDay(ZoneId.systemDefault()).toInstant().toString()
}.getOrNull()

data class TurnBillingScope(
    val conversationId: String,
    val turnId: String,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AnswerBillSheet(
    billId: String? = null,
    turnScope: TurnBillingScope? = null,
    currentConversationId: String,
    billingRepository: BillingRepository,
    billingUpdates: SharedFlow<BillingUpdateEvent>,
    billingResyncs: SharedFlow<Int>? = null,
    onOpenConversation: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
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
                    text = "本轮账单",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                IconButton(onClick = onDismiss) {
                    Icon(
                        imageVector = Icons.Outlined.Close,
                        contentDescription = "关闭账单",
                        tint = colors.secondary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 480.dp)
                    .verticalScroll(rememberScrollState())
                    .padding(bottom = 16.dp),
            ) {
                when {
                    turnScope != null -> TurnBillingCard(
                        scope = turnScope,
                        currentConversationId = currentConversationId,
                        billingRepository = billingRepository,
                        billingUpdates = billingUpdates,
                        billingResyncs = billingResyncs,
                        onOpenConversation = { id ->
                            onDismiss()
                            onOpenConversation(id)
                        },
                    )
                    !billId.isNullOrBlank() -> BillDetailCard(
                        billId = billId,
                        currentConversationId = currentConversationId,
                        billingRepository = billingRepository,
                        billingUpdates = billingUpdates,
                        billingResyncs = billingResyncs,
                        onOpenConversation = { id ->
                            onDismiss()
                            onOpenConversation(id)
                        },
                    )
                    else -> Text(
                        text = "本轮暂无账单。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.secondary,
                    )
                }
            }
        }
    }
}

@Composable
private fun TurnBillingCard(
    scope: TurnBillingScope,
    currentConversationId: String,
    billingRepository: BillingRepository,
    billingUpdates: SharedFlow<BillingUpdateEvent>,
    billingResyncs: SharedFlow<Int>?,
    onOpenConversation: (String) -> Unit,
) {
    val colors = PaTheme.colors
    var report by remember(scope.conversationId, scope.turnId) { mutableStateOf<TurnBillingReport?>(null) }
    var empty by remember(scope.conversationId, scope.turnId) { mutableStateOf(false) }
    var error by remember(scope.conversationId, scope.turnId) { mutableStateOf<String?>(null) }
    var selectedBillId by remember(scope.conversationId, scope.turnId) { mutableStateOf("") }
    var refresh by remember(scope.conversationId, scope.turnId) { mutableIntStateOf(0) }

    LaunchedEffect(scope.turnId, billingUpdates) {
        billingUpdates.collect { event ->
            if (event.turnId == scope.turnId) refresh++
        }
    }

    LaunchedEffect(scope.turnId, billingResyncs) {
        billingResyncs?.collect {
            refresh++
        }
    }

    LaunchedEffect(scope.conversationId, scope.turnId, refresh) {
        error = null
        billingRepository.getTurnBilling(scope.conversationId, scope.turnId)
            .onSuccess { loaded ->
                report = loaded
                empty = false
            }
            .onFailure { err ->
                if (err is ApiException && err.status == 404) {
                    report = null
                    empty = true
                } else {
                    error = err.message ?: "账单读取失败。"
                }
            }
    }

    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (error != null) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text = error!!, style = MaterialTheme.typography.bodySmall, color = colors.danger)
                PaSecondaryButton(text = "重试", onClick = { refresh++ })
            }
        }
        when {
            empty -> Text(
                text = "本轮暂无账单。",
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
            )
            report == null && error == null -> Text(
                text = "正在读取账单…",
                style = MaterialTheme.typography.bodySmall,
                color = colors.secondary,
            )
            report != null -> {
                val loaded = report!!
                loaded.totals.forEach { total ->
                    val summary = buildString {
                        append("实扣 ")
                        append(total.currency)
                        append(' ')
                        append(total.charged)
                        append(" · 冲正 ")
                        append(total.currency)
                        append(' ')
                        append(total.reversed)
                        if (total.pending > 0) {
                            append(" · ")
                            append(total.pending)
                            append(" 笔待结算")
                        }
                    }
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(horizontal = 12.dp, vertical = 9.dp),
                    ) {
                        Text(
                            text = summary,
                            style = MaterialTheme.typography.bodySmall.copy(
                                fontWeight = FontWeight.Medium,
                                fontFeatureSettings = "tnum",
                            ),
                            color = colors.ink,
                        )
                    }
                }

                loaded.items.forEach { item ->
                    val expanded = selectedBillId == item.id
                    TurnBillingItemCard(
                        item = item,
                        expanded = expanded,
                        onToggle = {
                            selectedBillId = if (expanded) "" else item.id
                        },
                        expandedContent = {
                            BillDetailCard(
                                billId = item.id,
                                currentConversationId = currentConversationId,
                                billingRepository = billingRepository,
                                billingUpdates = billingUpdates,
                                billingResyncs = billingResyncs,
                                onOpenConversation = onOpenConversation,
                            )
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun TurnBillingItemCard(
    item: TurnBillingItem,
    expanded: Boolean,
    onToggle: () -> Unit,
    expandedContent: @Composable () -> Unit,
) {
    val colors = PaTheme.colors
    val label = if (!item.agent.isNullOrBlank()) "子报告 · ${item.agent}" else "主回答"
    val status = STATE_LABELS[item.state] ?: item.state

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(onClick = onToggle)
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = colors.ink,
                )
                Text(
                    text = "${item.modelId} · $status",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.secondary,
                )
            }
            Text(
                text = "${item.currency} ${item.charged}",
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontWeight = FontWeight.SemiBold,
                    fontFeatureSettings = "tnum",
                ),
                color = colors.ink,
            )
            Icon(
                imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                contentDescription = if (expanded) "收起明细" else "展开明细",
                tint = colors.secondary,
                modifier = Modifier.size(18.dp),
            )
        }
        AnimatedVisibility(visible = expanded) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 12.dp, bottom = 12.dp),
            ) {
                HorizontalDivider(color = colors.divider, modifier = Modifier.padding(bottom = 10.dp))
                expandedContent()
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WalletSheet(
    redemptionEnabled: Boolean,
    currentConversationId: String,
    billingRepository: BillingRepository,
    billingUpdates: SharedFlow<BillingUpdateEvent>,
    onOpenConversation: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = PaTheme.colors
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var activeTab by rememberSaveable { mutableStateOf(WalletTab.WALLET) }
    var wallet by remember { mutableStateOf<WalletSnapshot?>(null) }
    var ledger by remember { mutableStateOf<LedgerPage?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var redeemCode by rememberSaveable { mutableStateOf("") }

    suspend fun loadWalletAndLedger(cursor: String? = null) {
        busy = true
        error = null
        runCatching {
            coroutineScope {
                val walletDef = async { billingRepository.getWallet() }
                val ledgerDef = async { billingRepository.getLedger(cursor) }
                val latestWallet = walletDef.await().getOrThrow()
                val latestLedger = ledgerDef.await().getOrThrow()
                wallet = latestWallet
                ledger = if (cursor != null && ledger != null) {
                    latestLedger.copy(items = ledger!!.items + latestLedger.items)
                } else {
                    latestLedger
                }
            }
        }.onFailure { err ->
            error = err.message ?: "无法加载钱包，请重试。"
        }
        busy = false
    }

    LaunchedEffect(Unit) {
        loadWalletAndLedger()
    }

    LaunchedEffect(Unit) {
        billingUpdates.collect {
            loadWalletAndLedger()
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
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "余额与用量",
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(
                        onClick = { scope.launch { loadWalletAndLedger() } },
                        enabled = !busy,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Refresh,
                            contentDescription = "刷新钱包",
                            tint = colors.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    IconButton(onClick = { if (!busy) onDismiss() }, enabled = !busy) {
                        Icon(
                            imageVector = Icons.Outlined.Close,
                            contentDescription = "关闭钱包",
                            tint = colors.secondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.control)
                    .padding(3.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                WalletTab.entries.forEach { tab ->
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

            HorizontalDivider(color = colors.divider)

            when (activeTab) {
                WalletTab.WALLET -> {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 240.dp, max = 500.dp)
                            .verticalScroll(rememberScrollState())
                            .padding(bottom = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        wallet?.let { snap ->
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                WalletMetricCard("可用额度", "${snap.currency} ${snap.available}", prominent = true)
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    WalletMetricCard(
                                        label = "预留额度",
                                        value = "${snap.currency} ${snap.reserved}",
                                        modifier = Modifier.weight(1f),
                                    )
                                    WalletMetricCard(
                                        label = "7 天内到期",
                                        value = "${snap.currency} ${snap.expiring}",
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }

                        if (redemptionEnabled) {
                            HorizontalDivider(color = colors.divider)
                            PaTextField(
                                label = "兑换码",
                                value = redeemCode,
                                onValueChange = { if (it.length <= 64) redeemCode = it },
                                placeholder = "输入兑换码",
                                enabled = !busy,
                            )
                            PaPrimaryButton(
                                text = "兑换额度",
                                onClick = {
                                    val code = redeemCode.trim()
                                    if (code.isEmpty() || busy) return@PaPrimaryButton
                                    scope.launch {
                                        busy = true
                                        error = null
                                        notice = null
                                        billingRepository.redeem(code)
                                            .onSuccess { receipt ->
                                                wallet = receipt.wallet
                                                redeemCode = ""
                                                val expiryPart = receipt.expiresAt?.let {
                                                    "，有效至 ${formatBillTime(it)}"
                                                } ?: "，长期有效。"
                                                notice = "已到账 ${receipt.wallet.currency} ${receipt.amount}$expiryPart"
                                                loadWalletAndLedger()
                                            }
                                            .onFailure { err ->
                                                error = err.message ?: "兑换失败，请重试。"
                                                busy = false
                                            }
                                    }
                                },
                                enabled = redeemCode.trim().isNotEmpty(),
                                loading = busy,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        if (busy && wallet == null) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                CircularProgressIndicator(modifier = Modifier.size(15.dp), strokeWidth = 2.dp, color = colors.ink)
                                Text(text = "正在处理…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                            }
                        }
                        notice?.let { PaBanner(text = it, tone = BannerTone.Notice) }
                        error?.let {
                            PaBanner(text = it, tone = BannerTone.Error)
                            PaSecondaryButton(text = "刷新钱包", onClick = { scope.launch { loadWalletAndLedger() } }, enabled = !busy)
                        }
                    }
                }

                WalletTab.LEDGER -> {
                    val currency = wallet?.currency.orEmpty()
                    val page = ledger
                    LazyColumn(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 240.dp, max = 500.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (error != null) {
                            item(key = "ledger-err") { PaBanner(text = error!!, tone = BannerTone.Error) }
                        }
                        if (page == null && busy) {
                            item(key = "ledger-loading") {
                                Text(text = "正在加载余额流水…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                            }
                        } else if (page != null && page.items.isEmpty()) {
                            item(key = "ledger-empty") {
                                Text(text = "暂无流水。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                            }
                        } else if (page != null) {
                            items(page.items, key = { it.id }) { entry ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(PaShapeTokens.panel)
                                        .background(colors.rail)
                                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            text = LEDGER_KIND_LABELS[entry.kind] ?: entry.kind,
                                            style = MaterialTheme.typography.bodyMedium,
                                            fontWeight = FontWeight.Medium,
                                            color = colors.ink,
                                        )
                                        Text(
                                            text = formatBillTime(entry.createdAt),
                                            style = MaterialTheme.typography.bodySmall,
                                            color = colors.secondary,
                                        )
                                    }
                                    Text(
                                        text = "$currency ${entry.amount}".trim(),
                                        style = MaterialTheme.typography.bodyMedium.copy(
                                            fontWeight = FontWeight.SemiBold,
                                            fontFeatureSettings = "tnum",
                                        ),
                                        color = colors.ink,
                                    )
                                }
                            }
                            if (!page.nextCursor.isNullOrBlank()) {
                                item(key = "ledger-more") {
                                    PaSecondaryButton(
                                        text = "更多流水",
                                        onClick = { scope.launch { loadWalletAndLedger(page.nextCursor) } },
                                        enabled = !busy,
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                            }
                        }
                        item(key = "ledger-spacer") { Spacer(modifier = Modifier.height(12.dp)) }
                    }
                }

                WalletTab.USAGE -> {
                    BillingUsagePanel(
                        currentConversationId = currentConversationId,
                        billingRepository = billingRepository,
                        billingUpdates = billingUpdates,
                        onOpenConversation = { id ->
                            onDismiss()
                            onOpenConversation(id)
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun WalletMetricCard(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    prominent: Boolean = false,
) {
    val colors = PaTheme.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(PaShapeTokens.panel)
            .background(colors.rail)
            .border(1.dp, colors.divider, PaShapeTokens.panel)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(text = label, style = MaterialTheme.typography.labelMedium, color = colors.secondary)
        Text(
            text = value,
            style = (if (prominent) MaterialTheme.typography.headlineSmall else MaterialTheme.typography.titleMedium).copy(
                fontFeatureSettings = "tnum",
            ),
            color = colors.ink,
        )
    }
}

@Composable
private fun BillingUsagePanel(
    currentConversationId: String,
    billingRepository: BillingRepository,
    billingUpdates: SharedFlow<BillingUpdateEvent>,
    onOpenConversation: (String) -> Unit,
) {
    val colors = PaTheme.colors
    var filtersExpanded by remember { mutableStateOf(false) }
    var fromDateInput by rememberSaveable { mutableStateOf("") }
    var toDateInput by rememberSaveable { mutableStateOf("") }
    var channelFilter by rememberSaveable { mutableStateOf("") }
    var modelFilter by rememberSaveable { mutableStateOf("") }
    var stateFilter by rememberSaveable { mutableStateOf("") }

    var appliedFrom by remember { mutableStateOf<String?>(null) }
    var appliedTo by remember { mutableStateOf<String?>(null) }
    var appliedChannel by remember { mutableStateOf<String?>(null) }
    var appliedModel by remember { mutableStateOf<String?>(null) }
    var appliedState by remember { mutableStateOf<String?>(null) }

    var usage by remember { mutableStateOf<UsageReport?>(null) }
    var cursor by remember { mutableStateOf<String?>(null) }
    var refreshCounter by remember { mutableIntStateOf(0) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var expandedBillId by remember { mutableStateOf("") }
    var seriesExpanded by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        billingUpdates.collect {
            cursor = null
            refreshCounter++
        }
    }

    LaunchedEffect(appliedFrom, appliedTo, appliedChannel, appliedModel, appliedState, cursor, refreshCounter) {
        loading = true
        error = null
        val tz = TimeZone.getDefault().id.ifBlank { "UTC" }
        val activeFrom = if (cursor != null && usage != null) usage!!.from else appliedFrom
        val activeTo = if (cursor != null && usage != null) usage!!.to else appliedTo
        billingRepository.getUsage(
            timezone = tz,
            from = activeFrom,
            to = activeTo,
            channel = appliedChannel,
            model = appliedModel,
            state = appliedState,
            cursor = cursor,
        ).onSuccess { result ->
            usage = if (cursor != null && usage != null) {
                result.copy(items = usage!!.items + result.items)
            } else {
                result
            }
        }.onFailure { err ->
            error = err.message ?: "消耗记录加载失败。"
        }
        loading = false
    }

    LazyColumn(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 240.dp, max = 500.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item(key = "usage-filter-toggle") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(PaShapeTokens.control)
                    .background(colors.rail)
                    .border(1.dp, colors.divider, PaShapeTokens.control)
                    .clickable { filtersExpanded = !filtersExpanded }
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.FilterList,
                        contentDescription = null,
                        tint = colors.secondary,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(text = "筛选条件", style = MaterialTheme.typography.labelMedium, color = colors.ink)
                }
                Icon(
                    imageVector = if (filtersExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    contentDescription = null,
                    tint = colors.secondary,
                    modifier = Modifier.size(16.dp),
                )
            }
        }

        if (filtersExpanded) {
            item(key = "usage-filters") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(PaShapeTokens.panel)
                        .background(colors.rail)
                        .border(1.dp, colors.divider, PaShapeTokens.panel)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        PaTextField(
                            label = "开始日期",
                            value = fromDateInput,
                            onValueChange = { fromDateInput = it },
                            placeholder = "YYYY-MM-DD",
                            modifier = Modifier.weight(1f),
                        )
                        PaTextField(
                            label = "结束日期",
                            value = toDateInput,
                            onValueChange = { toDateInput = it },
                            placeholder = "YYYY-MM-DD",
                            modifier = Modifier.weight(1f),
                        )
                    }
                    PaTextField(
                        label = "模型 ID",
                        value = modelFilter,
                        onValueChange = { if (it.length <= 257) modelFilter = it },
                        placeholder = "留空查询全部模型",
                    )
                    FilterChipRow(
                        label = "渠道",
                        options = listOf("" to "全部") + CHANNEL_LABELS.entries.map { it.key to it.value },
                        selected = channelFilter,
                        onSelect = { channelFilter = it },
                    )
                    FilterChipRow(
                        label = "状态",
                        options = listOf("" to "全部") + STATE_LABELS.entries.map { it.key to it.value },
                        selected = stateFilter,
                        onSelect = { stateFilter = it },
                    )
                    PaPrimaryButton(
                        text = "查询消耗",
                        onClick = {
                            appliedFrom = dateToStartIso(fromDateInput)
                            appliedTo = dateToExclusiveEndIso(toDateInput)
                            appliedChannel = channelFilter.takeIf { it.isNotBlank() }
                            appliedModel = modelFilter.trim().takeIf { it.isNotBlank() }
                            appliedState = stateFilter.takeIf { it.isNotBlank() }
                            usage = null
                            expandedBillId = ""
                            cursor = null
                            refreshCounter++
                            filtersExpanded = false
                        },
                        enabled = !loading,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }

        if (loading && usage == null) {
            item(key = "usage-loading") {
                Text(text = "正在读取消耗记录…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
            }
        }

        if (error != null) {
            item(key = "usage-error") {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    PaBanner(text = error!!, tone = BannerTone.Error)
                    PaSecondaryButton(text = "重试", onClick = { refreshCounter++ })
                }
            }
        }

        usage?.let { report ->
            item(key = "usage-summary") {
                Text(
                    text = "${report.summary.requests} 笔 · 实扣 ${report.currency} ${report.summary.charged} · 冲正 ${report.currency} ${report.summary.reversed}",
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontWeight = FontWeight.SemiBold,
                        fontFeatureSettings = "tnum",
                    ),
                    color = colors.ink,
                )
            }

            if (report.series.isNotEmpty()) {
                item(key = "usage-series") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.control)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.control)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { seriesExpanded = !seriesExpanded },
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(text = "按日查看汇总", style = MaterialTheme.typography.labelMedium, color = colors.ink)
                            Icon(
                                imageVector = if (seriesExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                                contentDescription = null,
                                tint = colors.secondary,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                        AnimatedVisibility(visible = seriesExpanded) {
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                report.series.forEach { day ->
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text(
                                            text = "${day.key} · ${day.requests} 笔",
                                            style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                                            color = colors.secondary,
                                        )
                                        Text(
                                            text = "实扣 ${report.currency} ${day.charged} · 冲正 ${day.reversed}",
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

            if (report.items.isEmpty()) {
                item(key = "usage-empty") {
                    Text(text = "该时段暂无消耗记录。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
                }
            } else {
                items(report.items, key = { it.id }) { bill ->
                    val expanded = expandedBillId == bill.id
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PaShapeTokens.panel)
                            .background(colors.rail)
                            .border(1.dp, colors.divider, PaShapeTokens.panel)
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { expandedBillId = if (expanded) "" else bill.id },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = bill.modelId,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = colors.ink,
                                )
                                Text(
                                    text = "${formatBillTime(bill.createdAt)} · ${CHANNEL_LABELS[bill.channel] ?: bill.channel} · ${billStatusLabel(bill.phase, bill.state)}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.secondary,
                                )
                            }
                            Text(
                                text = "${bill.currency} ${bill.charged}",
                                style = MaterialTheme.typography.bodyMedium.copy(
                                    fontWeight = FontWeight.SemiBold,
                                    fontFeatureSettings = "tnum",
                                ),
                                color = colors.ink,
                            )
                        }

                        if (expanded) {
                            HorizontalDivider(color = colors.divider)
                            BillDetailCard(
                                billId = bill.id,
                                currentConversationId = currentConversationId,
                                billingRepository = billingRepository,
                                billingUpdates = billingUpdates,
                                onOpenConversation = onOpenConversation,
                            )
                        }
                    }
                }
            }

            if (!report.nextCursor.isNullOrBlank()) {
                item(key = "usage-more") {
                    PaSecondaryButton(
                        text = "更多消耗记录",
                        onClick = { cursor = report.nextCursor },
                        enabled = !loading && error == null,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }

        item(key = "usage-spacer") { Spacer(modifier = Modifier.height(12.dp)) }
    }
}

@Composable
private fun FilterChipRow(
    label: String,
    options: List<Pair<String, String>>,
    selected: String,
    onSelect: (String) -> Unit,
) {
    val colors = PaTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(text = label, style = MaterialTheme.typography.labelMedium, color = colors.secondary)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            options.forEach { (id, title) ->
                val active = id == selected
                Box(
                    modifier = Modifier
                        .clip(PaShapeTokens.pill)
                        .background(if (active) colors.accent else colors.surface)
                        .border(1.dp, if (active) colors.accent else colors.controlBorder, PaShapeTokens.pill)
                        .clickable { onSelect(id) }
                        .padding(horizontal = 10.dp, vertical = 5.dp),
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

@Composable
fun BillDetailCard(
    billId: String,
    currentConversationId: String,
    billingRepository: BillingRepository,
    billingUpdates: SharedFlow<BillingUpdateEvent>,
    billingResyncs: SharedFlow<Int>? = null,
    onOpenConversation: (String) -> Unit,
) {
    val colors = PaTheme.colors
    var bill by remember(billId) { mutableStateOf<BillDetail?>(null) }
    var error by remember(billId) { mutableStateOf<String?>(null) }
    var refresh by remember(billId) { mutableIntStateOf(0) }

    LaunchedEffect(billId) {
        billingUpdates.collect { event ->
            if (event.id == billId) refresh++
        }
    }

    LaunchedEffect(billId, billingResyncs) {
        billingResyncs?.collect {
            refresh++
        }
    }

    LaunchedEffect(billId, refresh) {
        error = null
        billingRepository.getBillDetail(billId)
            .onSuccess { bill = it }
            .onFailure { error = it.message ?: "账单读取失败。" }
    }

    if (error != null) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(text = error!!, style = MaterialTheme.typography.bodySmall, color = colors.danger)
            PaSecondaryButton(text = "重试", onClick = { refresh++ })
        }
        return
    }
    val detail = bill
    if (detail == null) {
        Text(text = "正在读取账单…", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
        return
    }

    val numFmt = NumberFormat.getIntegerInstance(Locale.CHINA)
    val rows = listOf(
        Triple("普通输入", detail.counts?.getOrNull(0)?.let(numFmt::format) ?: "—", detail.price.input to (detail.subtotals?.getOrNull(0) ?: "—")),
        Triple("缓存读取", detail.counts?.getOrNull(1)?.let(numFmt::format) ?: "—", detail.price.cacheRead to (detail.subtotals?.getOrNull(1) ?: "—")),
        Triple("缓存写入", detail.counts?.getOrNull(2)?.let(numFmt::format) ?: "—", detail.price.cacheWrite to (detail.subtotals?.getOrNull(2) ?: "—")),
        Triple("输出", detail.counts?.getOrNull(3)?.let(numFmt::format) ?: "—", detail.price.output to (detail.subtotals?.getOrNull(3) ?: "—")),
    )

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            text = buildString {
                append(detail.upstreamModel.ifBlank { detail.modelId })
                append(" · ")
                append(billStatusLabel(detail.phase, detail.state))
                if (!detail.settledAt.isNullOrBlank()) {
                    append(" · ")
                    append(formatBillTime(detail.settledAt))
                }
            },
            style = MaterialTheme.typography.bodySmall,
            color = colors.secondary,
        )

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
                    BillCell("类别", bold = true, minWidth = 76)
                    BillCell("token", bold = true, minWidth = 76)
                    BillCell("${detail.currency}/百万 token", bold = true, minWidth = 108)
                    BillCell("金额", bold = true, minWidth = 86)
                }
                rows.forEach { (label, count, priceAndSubtotal) ->
                    HorizontalDivider(color = colors.divider)
                    Row(modifier = Modifier.fillMaxWidth()) {
                        BillCell(label, bold = false, minWidth = 76)
                        BillCell(count, bold = false, minWidth = 76)
                        BillCell(priceAndSubtotal.first, bold = false, minWidth = 108)
                        BillCell(priceAndSubtotal.second, bold = false, minWidth = 86)
                    }
                }
            }
        }

        if (detail.counts == null) {
            Text(text = "暂无可核实的完整用量。", style = MaterialTheme.typography.bodySmall, color = colors.secondary)
        }

        Text(
            text = "理论费用 ${detail.calculated ?: "—"} · 舍入差额 ${detail.rounding ?: "—"} · 平台承担 ${detail.platformCovered} · 实扣 ${detail.charged} ${detail.currency}",
            style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
            color = colors.ink,
        )

        if (!detail.reversalId.isNullOrBlank()) {
            Text(
                text = "已冲正 ${detail.currency} ${detail.reversed}" +
                    (detail.reversedAt?.let { " · ${formatBillTime(it)}" } ?: ""),
                style = MaterialTheme.typography.bodySmall.copy(fontFeatureSettings = "tnum"),
                color = colors.warning,
            )
        }

        detail.ledgerId?.takeIf { it.isNotBlank() }?.let { ledgerId ->
            Text(
                text = "流水 ID $ledgerId",
                style = MaterialTheme.typography.labelMedium,
                color = colors.secondary,
            )
        }

        val targetConversation = detail.conversationId?.takeIf { it.isNotBlank() && it != currentConversationId }
        if (targetConversation != null) {
            Row(
                modifier = Modifier
                    .clip(PaShapeTokens.xs)
                    .clickable { onOpenConversation(targetConversation) }
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                    contentDescription = null,
                    tint = colors.ink,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = "查看原会话",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Medium,
                    color = colors.ink,
                )
            }
        }
    }
}

@Composable
private fun BillCell(text: String, bold: Boolean, minWidth: Int) {
    Box(
        modifier = Modifier
            .widthIn(min = minWidth.dp, max = 180.dp)
            .padding(horizontal = 8.dp, vertical = 6.dp),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall.copy(
                fontWeight = if (bold) FontWeight.SemiBold else FontWeight.Normal,
                fontFeatureSettings = "tnum",
            ),
            color = PaTheme.colors.ink,
        )
    }
}
