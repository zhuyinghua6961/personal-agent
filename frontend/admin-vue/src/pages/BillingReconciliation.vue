<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import {
  AlertTriangle,
  BadgeCheck,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  Eye,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  ShieldCheck,
  Undo2,
} from 'lucide-vue-next';
import { account, api } from '../session';
import { dateLabel, errorMessage, payload } from '../api';
import Feedback from '../components/Feedback.vue';
import ListState from '../components/ListState.vue';
import Modal from '../components/Modal.vue';
import BillingTabs from './billing/BillingTabs.vue';
import PageHeading from '../components/PageHeading.vue';

const path = '/v1/admin/billing/reconciliation';
const settingsPath = '/v1/admin/billing/settings';
const liveControlPath = '/v1/admin/billing/live-control';
const requestPath = '/v1/admin/billing/requests/';
const enabled = computed(() => account.value?.billing?.wallet === true);
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const channels: Record<string, string> = { web: '网页', qq: 'QQ', scheduled: '定时任务', desktop: '桌面本地' };
const phases: Record<string, string> = { off: '已暂停', shadow: '试算', live: '实扣' };
const states: Record<string, string> = { pending: '待处理', reserved: '已预留', waiting: '待结算', charged: '已结算', waived: '免单' };
const actions = { retry: '重试结算', waive: '人工免单', reverse: '全额冲正' };
const evidenceLabels: Record<string, string> = { delivered: '已交付', user_cancelled_visible: '取消时已有可见回复',
  user_cancelled_empty: '取消时无可见回复', failed: '交付失败' };
type Totals = { requests: number; charged: string; reversed: string; calculated: string; anomalies: number;
  costUsd: string | null; costKnown: number; costComplete: boolean };
type Row = { id: string; requestId?: string; accountId: string; createdAt: string; settledAt?: string; modelId: string; channel: string;
  phase: string; state: string; charged: string; reversed: string; calculated: string | null; anomaly: boolean; reason?: string };
type Report = { items: Row[]; summary: Totals; series: (Totals & { key: string })[]; currency: string; nextCursor: string | null; from: string; to: string };
type LiveControl = { paused: boolean; revision: number };
type Pilot = { mode: string; configuredMode: string; currency: string; configuredAccountIds: string[]; activeAccountIds: string[];
  rolloutPercent: number; control: LiveControl;
  integrity: { alertCount: number; lastCheckedAt: string | null;
    alerts: { grantId: string; accountId: string; firstSeenAt: string; balanceMismatch: boolean; holdMismatch: boolean }[] };
  backlog: { phase: string; open: number; due: number; oldest: string; held: string }[] };
type Detail = Row & { sourceId: string; upstreamModel: string; modelVersion: string; reserved: string; ledgerId?: string;
  reversalId?: string; reversedAt?: string; deliveryOutcome?: string; deliveredAt?: string; deliveryDeadline?: string; nextCheck?: string;
  deliveryReason?: string; startedAt?: string; startBy?: string; usageReceivedAt?: string; usageConflicts?: number; costUsd?: string;
  platformCovered: string; counts?: number[]; usage?: Record<string, string | number | boolean | null>; price: Record<string, string>;
  holds: { grantId: string; amount: string }[] };
const report = ref<Report>();
const pilot = ref<Pilot>();
const pilotError = ref('');
const liveChange = ref<LiveControl>();
const liveReason = ref('');
const liveBusy = ref(false);
const liveError = ref('');
const liveNotice = ref('');
const liveTrigger = ref<HTMLButtonElement>();
let liveSubmission: { input: string; key: string } | undefined;
const pilotLoading = ref(false);
const pilotController = new AbortController();
const inactivePilotIds = computed(() => pilot.value?.configuredAccountIds.filter((id) => !pilot.value?.activeAccountIds.includes(id)) ?? []);
const detail = ref<Detail>();
const detailID = ref('');
const action = ref<keyof typeof actions>();
const reason = ref('');
const busy = ref(false);
const loading = ref(false);
const detailLoading = ref(false);
const error = ref('');
const detailError = ref('');
const notice = ref('');
const filter = ref({ from: '', to: '', channel: '', model: '', state: '', phase: '', accountId: '', request: '', group: 'day', anomaly: false });
let filters = new URLSearchParams({ timezone });
let reportRequest: AbortController | undefined;
let detailRequest: AbortController | undefined;
let trigger: HTMLElement | null = null;
let submission: { input: string; key: string } | undefined;
const stateLabel = (row: Row) => row.phase === 'shadow' && row.state === 'charged' ? '已完成' : states[row.state] ?? row.state;
const terminal = computed(() => detail.value && ['waived', 'charged'].includes(detail.value.state));
const fieldLabels = ['普通输入', '缓存读取', '缓存写入', '输出'];
const fieldKeys = ['input', 'cacheRead', 'cacheWrite', 'output'];

function applyFilters() {
  const { from, to, channel, model, state, phase, accountId, request, group, anomaly } = filter.value;
  filters = new URLSearchParams({ timezone, channel, model: model.trim(), state, phase, accountId: accountId.trim(), request: request.trim(), group, anomaly: String(anomaly) });
  if (from) filters.set('from', new Date(from + 'T00:00:00').toISOString());
  if (to) {
    const end = new Date(to + 'T00:00:00');
    end.setDate(end.getDate() + 1);
    filters.set('to', end.toISOString());
  }
  report.value = undefined;
  void load();
  void loadPilot();
}

function reportParams() {
  const params = new URLSearchParams(filters);
  if (report.value) {
    params.set('from', report.value.from);
    params.set('to', report.value.to);
  }
  return params;
}
const csvLink = computed(() => {
  const params = reportParams();
  params.set('format', 'csv');
  return path + '?' + params;
});

async function loadPilot() {
  if (pilotLoading.value) return;
  pilotLoading.value = true;
  pilotError.value = '';
  try {
    pilot.value = await api<Pilot>(settingsPath, { signal: pilotController.signal });
  } catch (failure) {
    if (!pilotController.signal.aborted) pilotError.value = errorMessage(failure);
  } finally {
    pilotLoading.value = false;
  }
}

function openLiveChange() {
  if (!pilot.value) return;
  liveChange.value = { ...pilot.value.control, paused: !pilot.value.control.paused };
  liveReason.value = '';
  liveError.value = '';
  liveNotice.value = '';
  liveSubmission = undefined;
}

function closeLiveChange() {
  liveChange.value = undefined;
  void nextTick(() => liveTrigger.value?.focus());
}

async function saveLiveChange() {
  if (!liveChange.value || liveBusy.value || !liveReason.value.trim()) return;
  const input = { paused: liveChange.value.paused, expectedRevision: liveChange.value.revision, reason: liveReason.value.trim() };
  const serialized = JSON.stringify(input);
  if (liveSubmission?.input !== serialized) liveSubmission = { input: serialized, key: crypto.randomUUID() };
  liveBusy.value = true;
  liveError.value = '';
  try {
    await api<LiveControl>(liveControlPath, { ...payload('PUT', input), headers: { 'Idempotency-Key': liveSubmission.key } });
    liveNotice.value = input.paused ? '新请求实扣已暂停。' : '已恢复按部署范围实扣。';
    closeLiveChange();
    await loadPilot();
  } catch (failure) {
    liveError.value = errorMessage(failure);
    void loadPilot();
  } finally {
    liveBusy.value = false;
    if (!liveChange.value) void nextTick(() => liveTrigger.value?.focus());
  }
}

async function load(append = false) {
  if (!enabled.value) return;
  reportRequest?.abort();
  const controller = new AbortController();
  reportRequest = controller;
  const params = reportParams();
  if (append && report.value?.nextCursor) params.set('cursor', report.value.nextCursor);
  loading.value = true;
  error.value = '';
  try {
    const result = await api<Report>(path + '?' + params, { signal: controller.signal });
    if (!controller.signal.aborted) report.value = append && report.value ? { ...result, items: [...report.value.items, ...result.items] } : result;
  } catch (failure) {
    if (!controller.signal.aborted) error.value = errorMessage(failure);
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}

async function readDetail() {
  detailRequest?.abort();
  const controller = new AbortController();
  detailRequest = controller;
  detailLoading.value = true;
  detailError.value = '';
  try {
    const result = await api<Detail>(requestPath + detailID.value, { signal: controller.signal });
    if (!controller.signal.aborted) detail.value = result;
  } catch (failure) {
    if (!controller.signal.aborted) detailError.value = errorMessage(failure);
  } finally {
    if (!controller.signal.aborted) detailLoading.value = false;
  }
}

function open(id: string, event: MouseEvent) {
  trigger = event.currentTarget as HTMLElement;
  detailID.value = id;
  detail.value = undefined;
  notice.value = '';
  void readDetail();
}

function close() {
  detailRequest?.abort();
  detailID.value = '';
  action.value = undefined;
  void nextTick(() => trigger?.focus());
}

function choose(choice: keyof typeof actions) {
  action.value = choice;
  reason.value = '';
  detailError.value = '';
  submission = undefined;
  void nextTick(() => document.getElementById('billing-resolution-reason')?.focus());
}

async function resolve() {
  if (!detail.value || !action.value || !reason.value.trim() || busy.value) return;
  const operation = action.value;
  const input = operation === 'reverse' ? { reason: reason.value.trim() } : { action: operation, reason: reason.value.trim() };
  const key = JSON.stringify(input);
  if (submission?.input !== key) submission = { input: key, key: crypto.randomUUID() };
  busy.value = true;
  detailError.value = '';
  notice.value = '';
  try {
    await api(operation === 'reverse' ? '/v1/admin/billing/ledger/' + detail.value.ledgerId + '/reversal'
      : requestPath + detailID.value + '/resolution', { ...payload('POST', input), headers: { 'Idempotency-Key': submission.key } });
    action.value = undefined;
    notice.value = actions[operation] + '已提交。';
    await Promise.all([readDetail(), load(), loadPilot()]);
    await nextTick(() => document.getElementById('billing-detail-status')?.focus());
  } catch (failure) {
    detailError.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}

onMounted(() => { void load(); void loadPilot(); });
onUnmounted(() => { reportRequest?.abort(); detailRequest?.abort(); pilotController.abort(); });
</script>

<template>
  <section>
    <PageHeading title="计费对账">
      <a v-if="report && !loading" class="button" :href="csvLink" download>
        <Download :size="15" aria-hidden="true" />导出 CSV
      </a>
    </PageHeading>
    <BillingTabs current="reconciliation" />
    <div class="surface pilot-status">
      <Feedback :error="pilotError" :notice="liveNotice" />
      <div class="pilot-top">
        <p v-if="pilotLoading && !pilot" role="status" class="muted">正在读取计费状态…</p>
        <div v-if="pilot" class="pilot-summary">
          <span class="pilot-title"><ShieldCheck :size="16" aria-hidden="true" /><strong>新请求计费</strong></span>
          <span class="badge state-dot" :class="pilot.mode === 'live' ? 'green' : pilot.mode === 'shadow' ? 'amber' : 'gray'">
            {{ phases[pilot.mode] ?? pilot.mode }}
          </span>
          <span v-if="pilot.configuredMode === 'live'" class="muted">白名单 {{ pilot.activeAccountIds.length }} / {{ pilot.configuredAccountIds.length }} · 按比例放量 {{ pilot.rolloutPercent }}%</span>
          <span v-if="!pilot.backlog.length" class="muted">无在途账单</span>
        </div>
        <div class="pilot-actions">
          <button type="button" class="compact" :disabled="pilotLoading" @click="loadPilot">
            <RefreshCw :size="14" :class="{ spin: pilotLoading }" aria-hidden="true" />刷新计费状态
          </button>
          <button v-if="pilot && enabled && pilot.configuredMode === 'live'" ref="liveTrigger" type="button"
            class="compact" :class="pilot.control.paused ? 'primary' : 'danger'"
            :disabled="pilotLoading || liveBusy" @click="openLiveChange">
            <Play v-if="pilot.control.paused" :size="14" aria-hidden="true" />
            <Pause v-else :size="14" aria-hidden="true" />
            {{ pilot.control.paused ? '恢复实扣' : '暂停实扣' }}
          </button>
        </div>
      </div>
      <p v-if="pilot?.configuredMode === 'live' && inactivePilotIds.length" class="muted">不存在或已停用的试点账号 {{ inactivePilotIds.join('、') }}</p>
      <ul v-if="pilot?.backlog.length" class="pilot-backlog">
        <li v-for="backlog in pilot.backlog" :key="backlog.phase">{{ phases[backlog.phase] }}待结算 {{ backlog.open }} 笔
          · 到期检查 {{ backlog.due }} 笔 · 最早 {{ dateLabel(backlog.oldest) }}
          <template v-if="backlog.phase === 'live'"> · 预留 {{ pilot.currency }} {{ backlog.held }}</template>
        </li>
      </ul>
      <details v-if="pilot && enabled" class="integrity">
        <summary>
          <AlertTriangle v-if="pilot.integrity.alertCount > 0" :size="15" class="danger-text" aria-hidden="true" />
          <CheckCircle2 v-else :size="15" class="integrity-ok" aria-hidden="true" />
          账本巡检 · {{ pilot.integrity.alertCount }} 项异常
        </summary>
        <p class="muted">最近一批巡检 {{ dateLabel(pilot.integrity.lastCheckedAt) }}</p>
        <ul v-if="pilot.integrity.alerts.length">
          <li v-for="alert in pilot.integrity.alerts" :key="alert.grantId">
            <span class="mono">{{ alert.accountId }} · {{ alert.grantId }}</span> · {{ dateLabel(alert.firstSeenAt) }}
            <span v-if="alert.balanceMismatch" class="danger-text">余额与账本分摊不一致</span>
            <span v-if="alert.holdMismatch" class="danger-text">预留与在途账单不一致</span>
          </li>
        </ul>
        <p v-if="pilot.integrity.alertCount > pilot.integrity.alerts.length" class="muted">显示最早发现的 {{ pilot.integrity.alerts.length }} 项。</p>
      </details>
    </div>
    <p v-if="!enabled" class="muted">此部署尚未启用钱包。</p>
    <template v-else>
      <form class="surface filters billing-filter" @submit.prevent="applyFilters">
        <label>开始日期<input v-model="filter.from" type="date" /></label>
        <label>结束日期<input v-model="filter.to" type="date" /></label>
        <label>渠道<select v-model="filter.channel"><option value="">全部渠道</option>
          <option v-for="(label, id) in channels" :key="id" :value="id">{{ label }}</option></select></label>
        <label>状态<select v-model="filter.state"><option value="">全部状态</option>
          <option v-for="(label, id) in states" :key="id" :value="id">{{ label }}</option></select></label>
        <label>计费阶段<select v-model="filter.phase"><option value="">全部阶段</option>
          <option value="shadow">试算</option><option value="live">实扣</option></select></label>
        <label>账号 ID<input v-model="filter.accountId" maxlength="200" placeholder="按账号筛选" /></label>
        <label>模型 ID<input v-model="filter.model" maxlength="257" placeholder="按模型筛选" /></label>
        <label>账单或请求 ID<input v-model="filter.request" maxlength="200" placeholder="账单/请求 ID" /></label>
        <label>汇总维度<select v-model="filter.group"><option value="day">按日</option><option value="model">按模型</option></select></label>
        <label class="checkbox-row"><input v-model="filter.anomaly" type="checkbox" />仅异常</label>
        <button class="primary" type="submit" :disabled="loading"><Search :size="15" aria-hidden="true" />查询</button>
      </form>
      <ListState :loading="loading" :error="error" :empty="!report?.items.length" empty-text="该时段暂无账单。" @retry="load()" />
      <template v-if="report">
        <div class="billing-kpi-grid">
          <div class="surface billing-kpi">
            <span>账单笔数</span>
            <strong>{{ report.summary.requests }}</strong>
          </div>
          <div class="surface billing-kpi">
            <span>异常笔数</span>
            <strong :class="{ 'danger-text': report.summary.anomalies > 0 }">{{ report.summary.anomalies }}</strong>
          </div>
          <div class="surface billing-kpi">
            <span>理论费用</span>
            <strong>{{ report.currency }} {{ report.summary.calculated }}</strong>
          </div>
          <div class="surface billing-kpi">
            <span>实扣金额</span>
            <strong>{{ report.currency }} {{ report.summary.charged }}</strong>
          </div>
          <div class="surface billing-kpi">
            <span>冲正金额</span>
            <strong>{{ report.currency }} {{ report.summary.reversed }}</strong>
          </div>
          <div class="surface billing-kpi">
            <span>供应商成本</span>
            <strong>USD {{ report.summary.costUsd ?? '未知' }}</strong>
            <small v-if="!report.summary.costComplete" class="muted">{{ report.summary.costKnown }} / {{ report.summary.requests }} 笔覆盖</small>
          </div>
        </div>
        <details v-if="report.series.length" class="surface billing-series">
          <summary>查看分组汇总（{{ report.series.length }}）</summary>
          <div class="table-scroll" tabindex="0" role="region" aria-label="对账汇总">
            <table><thead><tr><th>分组</th><th>笔数</th><th>异常</th><th>理论费用</th><th>实扣</th><th>冲正</th><th>成本 USD</th><th>成本覆盖</th></tr></thead>
              <tbody><tr v-for="row in report.series" :key="row.key">
                <td>{{ row.key }}</td><td>{{ row.requests }}</td><td :class="{ 'danger-text': row.anomalies > 0 }">{{ row.anomalies }}</td><td>{{ row.calculated }}</td>
                <td>{{ row.charged }}</td><td>{{ row.reversed }}</td><td>{{ row.costUsd ?? '未知' }}</td><td>{{ row.costKnown }} / {{ row.requests }}</td>
              </tr></tbody>
            </table>
          </div>
        </details>
        <div v-if="report.items.length" class="surface billing-table">
          <div class="table-scroll" tabindex="0" role="region" aria-label="待对账记录">
            <table><thead><tr><th>请求时间</th><th>模型 / 账号</th><th>渠道</th><th>状态</th><th>实扣</th><th>结算原因</th><th>操作</th></tr></thead>
              <tbody><tr v-for="row in report.items" :key="row.id">
                <td class="date-cell">{{ dateLabel(row.createdAt) }}</td>
                <td>{{ row.modelId }}<small class="muted mono billing-id">{{ row.accountId }}</small></td>
                <td>{{ channels[row.channel] }}</td>
                <td>
                  <span class="badge state-dot" :class="row.anomaly ? 'red' : row.state === 'charged' ? 'green' : row.state === 'waived' ? 'gray' : 'amber'">
                    {{ phases[row.phase] }} · {{ stateLabel(row) }}{{ row.anomaly ? ' · 异常' : '' }}
                  </span>
                </td>
                <td class="mono">{{ row.charged }}</td>
                <td>{{ row.reason ?? '—' }}</td>
                <td><button type="button" class="compact" @click="open(row.id, $event)"><Eye :size="14" aria-hidden="true" />详情</button></td>
              </tr></tbody>
            </table>
          </div>
        </div>
        <button v-if="report.nextCursor" type="button" :disabled="loading" @click="load(true)">
          <ChevronDown :size="15" aria-hidden="true" />更多账单
        </button>
      </template>
    </template>
    <Modal v-if="liveChange" :title="liveChange.paused ? '暂停实扣' : '恢复实扣'" :busy="liveBusy" @close="closeLiveChange">
      <Feedback :error="liveError" />
      <form id="billing-live-control" class="stack-form" @submit.prevent="saveLiveChange">
        <p>{{ liveChange.paused ? '之后的新请求暂停实扣。已有账单会继续结算。' : '新请求将按部署配置的白名单和比例实扣。' }}</p>
        <label>操作原因<textarea v-model="liveReason" maxlength="500" required :disabled="liveBusy" data-initial-focus /></label>
      </form>
      <template #footer>
        <div class="form-actions">
          <button type="button" :disabled="liveBusy" @click="closeLiveChange">取消</button>
          <button class="primary" type="submit" form="billing-live-control" :disabled="liveBusy || !liveReason.trim()">
            <Check :size="15" aria-hidden="true" />{{ liveChange.paused ? '确认暂停' : '确认恢复' }}
          </button>
        </div>
      </template>
    </Modal>
    <Modal v-if="detailID" title="账单对账详情" :busy="busy" @close="close">
      <Feedback :error="detailError" :notice="notice" />
      <p v-if="detailLoading" role="status" class="muted">正在读取账单…</p>
      <button v-if="detailError && !detail && !detailLoading" type="button" @click="readDetail">
        <RefreshCw :size="14" aria-hidden="true" />重试加载
      </button>
      <template v-if="detail">
        <p id="billing-detail-status" class="detail-status-banner" tabindex="-1">{{ phases[detail.phase] }} · {{ stateLabel(detail) }} · {{ detail.modelId }} · {{ detail.upstreamModel }}</p>
        <dl class="billing-evidence">
          <dt>账单 ID</dt><dd class="mono">{{ detail.id }}</dd><dt>服务请求 ID</dt><dd class="mono">{{ detail.requestId ?? '—' }}</dd>
          <dt>业务 ID / 账号</dt><dd class="mono">{{ detail.sourceId }} / {{ detail.accountId }}</dd><dt>价格版本</dt><dd>{{ detail.modelVersion }}</dd>
          <dt>开始 / 授权截止</dt><dd>{{ dateLabel(detail.startedAt) }} / {{ dateLabel(detail.startBy) }}</dd>
          <dt>交付情况</dt><dd>{{ detail.deliveryOutcome ? evidenceLabels[detail.deliveryOutcome] : '待记录' }} · {{ dateLabel(detail.deliveredAt) }} · {{ detail.deliveryReason ?? '—' }}</dd>
          <dt>交付截止 / 下次核对</dt><dd>{{ dateLabel(detail.deliveryDeadline) }} / {{ dateLabel(detail.nextCheck) }}</dd>
          <dt>用量接收 / 冲突</dt><dd>{{ dateLabel(detail.usageReceivedAt) }} / {{ detail.usageConflicts ?? 0 }}</dd>
          <dt>预留 / 理论 / 实扣</dt><dd class="mono">{{ detail.reserved }} / {{ detail.calculated ?? '—' }} / {{ detail.charged }} {{ report?.currency }}</dd>
          <dt>平台承担 / 成本</dt><dd class="mono">{{ detail.platformCovered }} {{ report?.currency }} / {{ detail.costUsd ?? '未知' }} USD</dd>
          <dt>结算原因 / 时间</dt><dd>{{ detail.reason ?? '—' }} / {{ dateLabel(detail.settledAt) }}</dd>
          <dt>扣费流水</dt><dd class="mono">{{ detail.ledgerId ?? '—' }}</dd>
          <template v-if="detail.reversalId"><dt>冲正流水</dt><dd class="mono">{{ detail.reversalId }} · {{ detail.reversed }} · {{ dateLabel(detail.reversedAt) }}</dd></template>
        </dl>
        <div class="table-scroll" tabindex="0" role="region" aria-label="实际用量和价格快照">
          <table><thead><tr><th>类别</th><th>token</th><th>价格 / 百万 token</th></tr></thead>
            <tbody><tr v-for="(key, index) in fieldKeys" :key="key">
              <td>{{ fieldLabels[index] }}</td><td class="mono">{{ detail.counts?.[index] ?? '—' }}</td><td class="mono">{{ detail.price[key] }}</td>
            </tr></tbody>
          </table>
        </div>
        <details v-if="detail.usage"><summary>用量事件</summary><dl class="billing-evidence">
          <template v-for="(value, key) in detail.usage" :key="key"><dt>{{ key }}</dt><dd class="mono">{{ value ?? '—' }}</dd></template>
        </dl></details>
        <details v-if="detail.holds?.length"><summary>预留分摊</summary>
          <ul><li v-for="hold in detail.holds" :key="hold.grantId" class="mono">{{ hold.grantId }} · {{ hold.amount }}</li></ul>
        </details>
        <form v-if="action" id="billing-resolution" class="stack-form billing-action" @submit.prevent="resolve">
          <p>{{ actions[action] }}<span v-if="action === 'reverse'"> · {{ report?.currency }} {{ detail.charged }}</span></p>
          <label>处理原因<textarea id="billing-resolution-reason" v-model="reason" maxlength="500" required :disabled="busy" /></label>
        </form>
      </template>
      <template #footer>
        <div class="form-actions">
          <template v-if="action">
            <button type="button" :disabled="busy" @click="action = undefined">取消</button>
            <button class="primary" type="submit" form="billing-resolution" :disabled="busy || !reason.trim()">
              <Check :size="15" aria-hidden="true" />确认{{ actions[action] }}
            </button>
          </template>
          <template v-else>
            <button type="button" @click="close">关闭</button>
            <button v-if="detail && !terminal" type="button" @click="choose('retry')"><RotateCw :size="14" aria-hidden="true" />重试结算</button>
            <button v-if="detail && !terminal" type="button" @click="choose('waive')"><BadgeCheck :size="14" aria-hidden="true" />人工免单</button>
            <button v-if="detail?.ledgerId && !detail.reversalId" type="button" class="danger" @click="choose('reverse')"><Undo2 :size="14" aria-hidden="true" />全额冲正</button>
          </template>
        </div>
      </template>
    </Modal>
  </section>
</template>

<style scoped>
.pilot-status { padding: 16px 18px; margin-bottom: 16px; overflow-wrap: anywhere; display: grid; gap: 10px; }
.pilot-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; }
.pilot-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
.pilot-title { display: inline-flex; align-items: center; gap: 6px; }
.pilot-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.integrity { border-top: 1px solid var(--divider); padding-top: 10px; margin: 0; }
.integrity summary { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; font-weight: 550; font-size: 13.5px; }
.integrity-ok { color: var(--success-ink); }
.integrity li + li { margin-top: 6px; }
.integrity li span { display: block; }
.pilot-backlog { margin: 0; padding-left: 1.3rem; font-size: 13px; color: var(--secondary); }

.billing-filter {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 10px;
  align-items: end;
  padding: 14px 16px;
  margin-bottom: 14px;
}
.billing-filter label { display: grid; gap: 5px; min-inline-size: 0; }
.billing-filter .checkbox-row { display: flex; align-items: center; gap: 8px; min-height: 36px; }
.billing-filter :is(input, select) { min-inline-size: 0; }

.billing-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 160px), 1fr));
  gap: 10px;
  margin-bottom: 14px;
  font-variant-numeric: tabular-nums;
}
.billing-kpi { display: grid; gap: 4px; padding: 13px 15px; }
.billing-kpi span { font-size: 12px; color: var(--secondary); }
.billing-kpi strong { font-size: 17px; font-weight: 650; }

.billing-series { padding: 12px 16px; margin-bottom: 14px; }
.billing-series summary { cursor: pointer; font-weight: 550; font-size: 13.5px; }
.billing-series .table-scroll { margin-top: 10px; }

.billing-table { margin: 0 0 14px; overflow: hidden; }
.billing-id { display: block; }
.detail-status-banner {
  padding: 9px 12px;
  margin-bottom: 12px;
  border-radius: var(--control-radius);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  font-weight: 550;
  font-size: 13px;
}
.billing-evidence { display: grid; grid-template-columns: minmax(6rem, auto) minmax(0, 1fr); gap: 6px 12px; font-size: 13px; margin-bottom: 12px; }
.billing-evidence dd { margin: 0; overflow-wrap: anywhere; }
.billing-evidence dt { color: var(--muted); }
details { margin-block: 10px; }
.billing-action { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
</style>
