<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Coins,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Search,
  Timer,
  Zap,
} from 'lucide-vue-next';
import { adminRequest, dateLabel, errorMessage } from '../api';
import ListState from '../components/ListState.vue';
import FilterToolbar from '../components/FilterToolbar.vue';
import PageHeading from '../components/PageHeading.vue';
import Pager from '../components/Pager.vue';
import RecordTable from '../components/RecordTable.vue';

interface ModelMetrics {
  requests: number;
  completed: number;
  failed: number;
  timeouts: number;
  cancelled: number;
  successRate: number | null;
  hitRate: number | null;
  durationMs: number | null;
  firstTokenMs: number | null;
}

interface Totals extends ModelMetrics {
  sessions: number;
  costUsd: number | null;
  outputTokens: number | null;
  inputTokens: number | null;
  cacheHitTokens: number | null;
  cacheReported: number;
  cacheKnownInputTokens: number | null;
  savingsUsd: number | null;
  priceReported: number;
}

interface Call {
  channel: string; traceId?: string | null; accountId?: string | null; conversationId?: string | null;
  id: string; requestId: string; startedAt: string; provider: string; model: string; purpose: string; status: string;
  inputTokens: number | null; outputTokens: number | null; cacheHitTokens: number | null; cacheMissTokens: number | null;
  cacheWriteTokens: number | null; savingsUsd: number | null; firstTokenMs: number | null; durationMs: number | null;
}

interface Report {
  summary: Totals;
  days: (ModelMetrics & { day: string })[];
  models: (ModelMetrics & { provider: string; model: string })[];
  routes: { provider: string; model: string }[];
  items: Call[];
}

const purposes: Record<string, string> = { answer: '主回答', intent: '意图识别', summary: '上下文压缩', vision: '视觉理解', ocr: 'OCR', title: '会话标题', skill_analysis: '技能分析', follow_up: '推荐追问' };
const statuses: Record<string, string> = { completed: '成功', failed: '失败', cancelled: '已取消', timeout: '超时' };
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const localDate = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });

function dateDaysAgo(daysAgo: number) {
  const value = new Date();
  value.setDate(value.getDate() - daysAgo);
  return localDate.format(value);
}

const quickRanges = [
  { id: '1d', label: '今天', daysAgo: 0 },
  { id: '7d', label: '近 7 天', daysAgo: 6 },
  { id: '30d', label: '近 30 天', daysAgo: 29 },
] as const;

const form = ref({
  from: dateDaysAgo(6),
  to: dateDaysAgo(0),
  provider: '',
  model: '',
  purpose: '',
  channel: '',
  status: '',
  accountId: '',
  conversationId: '',
});

const activeRange = computed(() => {
  const today = dateDaysAgo(0);
  if (form.value.to !== today) return '';
  return quickRanges.find((range) => form.value.from === dateDaysAgo(range.daysAgo))?.id ?? '';
});

function selectQuickRange(daysAgo: number) {
  form.value.from = dateDaysAgo(daysAgo);
  form.value.to = dateDaysAgo(0);
  filter();
}

function resetFilters() {
  form.value = {
    from: dateDaysAgo(6),
    to: dateDaysAgo(0),
    provider: '',
    model: '',
    purpose: '',
    channel: '',
    status: '',
    accountId: '',
    conversationId: '',
  };
  filter();
}

const report = ref<Report>();
const routeOptions = ref<Report['routes']>([]);
const providers = computed(() => [...new Set(routeOptions.value.map(({ provider }) => provider))]);
const models = computed(() => [...new Set(routeOptions.value.filter(({ provider }) => !form.value.provider || provider === form.value.provider).map(({ model }) => model))]);
const loading = ref(false);
const failure = ref('');
const page = ref(1);
let active: AbortController | undefined;
let query = new URLSearchParams();
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 8 });
const quantity = (value: number | null) => value == null ? '未知' : number.format(value);
const ratio = (value: number | null) => value == null ? '—' : percent.format(value);
const money = (value: number | null) => value == null ? '未知' : dollars.format(value);
const latency = (value: number | null) => value == null ? '—' : number.format(value) + ' ms';

const trendMetrics = { requests: '请求数', successRate: '成功率', hitRate: '缓存命中率' };
const trendMetric = ref<keyof typeof trendMetrics>('requests');
const hoveredDay = ref<string | null>(null);
const focusedDay = ref<number>();
const tabStop = ref(0);
const chart = ref<HTMLElement>();
const availableWidth = ref(0);

watch(chart, (element, _, onCleanup) => {
  if (!element) return;
  const observer = new ResizeObserver(([entry]) => {
    availableWidth.value = entry.contentRect.width;
  });
  observer.observe(element);
  onCleanup(() => observer.disconnect());
});

const trend = computed(() => {
  const data = report.value?.days ?? [];
  if (!data.length) return [];
  const days: { key: string; value: number | null }[] = [];
  const date = new Date(query.get('from') + 'T00:00:00Z');
  const end = new Date(query.get('to') + 'T00:00:00Z');
  const byDate = new Map(data.map((day) => [day.day, day]));
  while (date <= end) {
    const key = date.toISOString().slice(0, 10);
    const metric = trendMetric.value;
    days.push({ key, value: byDate.get(key)?.[metric] ?? (metric === 'requests' ? 0 : null) });
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return days;
});

const trendMax = computed(() => trendMetric.value === 'requests'
  ? Math.max(1, ...trend.value.map(({ value }) => value ?? 0))
  : 1);

const chartHeight = 168;
const chartPadTop = 18;
const chartPadBottom = 26;
const plotHeight = chartHeight - chartPadTop - chartPadBottom;
const chartWidth = computed(() => Math.max(availableWidth.value, trend.value.length * 46 + 64));
const barSlot = computed(() => (chartWidth.value - 64) / Math.max(1, trend.value.length));
const barWidth = computed(() => Math.min(44, Math.max(14, barSlot.value * 0.52)));
const chartTicks = computed(() => [1, 0.66, 0.33, 0].map((fraction) => ({
  y: chartPadTop + (1 - fraction) * plotHeight,
  label: trendMetric.value === 'requests'
    ? number.format(Math.round(trendMax.value * fraction))
    : percent.format(fraction),
})));

const activeDay = computed(() => trend.value.find(({ key }) => key === hoveredDay.value)
  ?? (focusedDay.value == null ? undefined : trend.value[focusedDay.value]));

function navigateTrend(event: KeyboardEvent, index: number) {
  const last = trend.value.length - 1;
  const destinations: Record<string, number> = {
    ArrowLeft: Math.max(0, index - 1),
    ArrowRight: Math.min(last, index + 1),
    Home: 0,
    End: last,
  };
  if (!Object.hasOwn(destinations, event.key)) return;
  event.preventDefault();
  hoveredDay.value = null;
  chart.value?.querySelector<SVGGElement>(`[data-day-index="${destinations[event.key]}"]`)?.focus();
}

watch(trend, (days, previous) => {
  if (days.length === previous.length && days[0]?.key === previous[0]?.key) return;
  tabStop.value = 0;
  focusedDay.value = undefined;
  hoveredDay.value = null;
  if (chart.value) chart.value.scrollLeft = 0;
});

function formatTrendValue(value: number | null) {
  return trendMetric.value === 'requests' ? quantity(value) : ratio(value);
}

async function load(target: number) {
  active?.abort();
  const request = new AbortController();
  active = request;
  loading.value = true;
  failure.value = '';
  try {
    const params = new URLSearchParams(query);
    params.set('page', String(target));
    const response = await adminRequest<Report>('/v1/admin/model-cache?' + params, { signal: request.signal });
    if (active !== request) return;
    report.value = response;
    routeOptions.value = response.routes;
    page.value = target;
  } catch (error) {
    if (active === request && !request.signal.aborted) {
      failure.value = errorMessage(error);
      report.value = undefined;
    }
  } finally {
    if (active === request) loading.value = false;
  }
}

function filter() {
  query = new URLSearchParams({ ...form.value, timeZone });
  report.value = undefined;
  page.value = 1;
  void load(1);
}

filter();
onBeforeUnmount(() => active?.abort());
</script>

<template>
  <section>
    <PageHeading title="模型监测">
      <div class="quick-ranges" role="group" aria-label="快捷日期范围">
        <button
          v-for="range in quickRanges"
          :key="range.id"
          type="button"
          class="compact"
          :aria-pressed="activeRange === range.id"
          :disabled="loading"
          @click="selectQuickRange(range.daysAgo)"
        >{{ range.label }}</button>
      </div>
      <button type="button" class="compact" :disabled="loading" @click="load(page)">
        <RefreshCw :size="14" :class="{ spin: loading }" aria-hidden="true" />刷新
      </button>
    </PageHeading>
    <FilterToolbar collapsible>
      <form class="filters surface monitoring-filters" autocomplete="off" @submit.prevent="filter">
        <label>开始日期<input v-model="form.from" name="from" type="date" :max="form.to" required /></label>
        <label>结束日期<input v-model="form.to" name="to" type="date" :min="form.from" required /></label>
        <label><span id="monitor-provider-label">供应商</span><select aria-labelledby="monitor-provider-label" v-model="form.provider" name="provider" @change="form.model = ''">
          <option value="">全部供应商</option>
          <option v-if="form.provider && !providers.includes(form.provider)" :value="form.provider">{{ form.provider }}</option>
          <option v-for="provider in providers" :key="provider">{{ provider }}</option>
        </select></label>
        <label><span id="monitor-model-label">模型</span><select aria-labelledby="monitor-model-label" v-model="form.model" name="model">
          <option value="">全部模型</option>
          <option v-if="form.model && !models.includes(form.model)" :value="form.model">{{ form.model }}</option>
          <option v-for="model in models" :key="model">{{ model }}</option>
        </select></label>
        <label><span id="monitor-purpose-label">调用用途</span><select aria-labelledby="monitor-purpose-label" v-model="form.purpose" name="purpose">
          <option value="">全部用途</option>
          <option v-for="(label, value) in purposes" :key="value" :value="value">{{ label }}</option>
        </select></label>
        <label>结果<select v-model="form.status" name="status"><option value="">全部结果</option><option v-for="(label, value) in statuses" :key="value" :value="value">{{ label }}</option></select></label>
        <label>渠道<select v-model="form.channel" name="channel"><option value="">全部渠道</option><option value="web">网页</option><option value="qq">QQ</option><option value="unknown">历史未标记</option></select></label>
        <label>用户 ID<input v-model.trim="form.accountId" name="accountId" spellcheck="false" maxlength="256" placeholder="按用户筛选" /></label>
        <label>会话 ID<input v-model.trim="form.conversationId" name="conversationId" spellcheck="false" maxlength="36" placeholder="按会话筛选" /></label>
        <div class="monitoring-filter-actions">
          <button type="button" :disabled="loading" @click="resetFilters"><RotateCcw :size="15" aria-hidden="true" />重置</button>
          <button class="primary" type="submit" :disabled="loading"><Search :size="15" aria-hidden="true" />查询</button>
        </div>
      </form>
    </FilterToolbar>
    <template v-if="report">
      <section class="monitoring-overview" aria-labelledby="monitor-overview-title">
        <h2 id="monitor-overview-title" class="visually-hidden">请求概览</h2>
        <div class="kpi-grid">
          <article class="surface kpi-card">
            <span class="kpi-label"><Activity :size="14" aria-hidden="true" />请求总数</span>
            <strong class="kpi-value">{{ quantity(report.summary.requests) }}</strong>
            <span class="kpi-sub">成功 {{ quantity(report.summary.completed) }} · 取消 {{ quantity(report.summary.cancelled) }}</span>
          </article>
          <article class="surface kpi-card">
            <span class="kpi-label"><CheckCircle2 :size="14" aria-hidden="true" />成功率</span>
            <strong class="kpi-value successful">{{ ratio(report.summary.successRate) }}</strong>
            <span class="kpi-sub">会话数 {{ quantity(report.summary.sessions) }}</span>
          </article>
          <article class="surface kpi-card">
            <span class="kpi-label"><AlertTriangle :size="14" aria-hidden="true" />失败 / 超时</span>
            <strong class="kpi-value" :class="{ failed: report.summary.failed + report.summary.timeouts > 0 }">
              {{ quantity(report.summary.failed) }} / {{ quantity(report.summary.timeouts) }}
            </strong>
            <span class="kpi-sub">失败 {{ quantity(report.summary.failed) }} · 超时 {{ quantity(report.summary.timeouts) }}</span>
          </article>
          <article class="surface kpi-card">
            <span class="kpi-label"><Zap :size="14" aria-hidden="true" />缓存命中率</span>
            <strong class="kpi-value">{{ ratio(report.summary.hitRate) }}</strong>
            <span class="kpi-sub">命中 {{ quantity(report.summary.cacheHitTokens) }} Token</span>
          </article>
          <article class="surface kpi-card">
            <span class="kpi-label"><Timer :size="14" aria-hidden="true" />平均耗时</span>
            <strong class="kpi-value">{{ latency(report.summary.durationMs) }}</strong>
            <span class="kpi-sub">首字延迟 {{ latency(report.summary.firstTokenMs) }}</span>
          </article>
          <article class="surface kpi-card">
            <span class="kpi-label"><Coins :size="14" aria-hidden="true" />估算费用</span>
            <strong class="kpi-value">{{ money(report.summary.costUsd) }}</strong>
            <span class="kpi-sub">缓存节省 {{ money(report.summary.savingsUsd) }}</span>
          </article>
        </div>
        <div class="surface monitoring-detail-strip">
          <dl v-if="report.summary.requests" class="monitoring-metrics">
            <div><dt>输入 Token</dt><dd>{{ quantity(report.summary.inputTokens) }}</dd></div>
            <div><dt>输出 Token</dt><dd>{{ quantity(report.summary.outputTokens) }}</dd></div>
            <div><dt>缓存命中 Token</dt><dd>{{ quantity(report.summary.cacheHitTokens) }}</dd></div>
            <div><dt>缓存覆盖请求</dt><dd>{{ quantity(report.summary.cacheReported) }} / {{ quantity(report.summary.requests) }}</dd></div>
          </dl>
          <p class="monitoring-note">
            成功率按全部请求计算。缓存命中率按有缓存数据的输入 Token 计算，覆盖 {{ quantity(report.summary.cacheReported) }} / {{ quantity(report.summary.requests) }} 次请求<span v-if="report.summary.cacheKnownInputTokens != null">、{{ quantity(report.summary.cacheKnownInputTokens) }} 个输入 Token</span>。<span v-if="report.summary.priceReported"> 缓存节省按有费率数据的 {{ quantity(report.summary.priceReported) }} 次请求估算。</span>
          </p>
        </div>
      </section>

      <section v-if="trend.length" class="surface monitoring-trend" aria-labelledby="monitor-trend-title">
        <header>
          <div class="trend-title-row">
            <h2 id="monitor-trend-title">每日趋势</h2>
            <span v-if="activeDay" class="trend-tooltip-pill" aria-live="polite">
              {{ activeDay.key }} · {{ trendMetrics[trendMetric] }}：<strong>{{ activeDay.value == null ? '无数据' : formatTrendValue(activeDay.value) }}</strong>
            </span>
          </div>
          <div class="trend-metrics segmented" role="group" aria-label="趋势指标">
            <button
              v-for="(label, metric) in trendMetrics"
              :key="metric"
              type="button"
              :aria-pressed="trendMetric === metric"
              @click="trendMetric = metric"
            >{{ label }}</button>
          </div>
        </header>
        <div ref="chart" class="monitoring-chart" role="region" :aria-label="'每日' + trendMetrics[trendMetric]">
          <svg
            :viewBox="`0 0 ${chartWidth} ${chartHeight}`"
            :style="{ minWidth: chartWidth + 'px' }"
            class="trend-svg"
            role="group"
            :aria-label="'每日' + trendMetrics[trendMetric] + '柱状图'"
            @mouseleave="hoveredDay = null"
          >
            <g v-for="(tick, idx) in chartTicks" :key="idx">
              <line
                :x1="44"
                :x2="chartWidth - 10"
                :y1="tick.y"
                :y2="tick.y"
                class="chart-grid-line"
              />
              <text x="38" :y="tick.y + 4" text-anchor="end" class="chart-axis-text">{{ tick.label }}</text>
            </g>
            <g
              v-for="(day, index) in trend"
              :key="day.key"
              class="chart-bar-group"
              :class="{ active: activeDay?.key === day.key }"
              :data-day-index="index"
              :tabindex="index === tabStop ? 0 : -1"
              role="group"
              :aria-label="`${day.key} ${trendMetrics[trendMetric]} ${day.value == null ? '无数据' : formatTrendValue(day.value)}`"
              @mouseenter="hoveredDay = day.key"
              @focus="tabStop = index; focusedDay = index"
              @blur="focusedDay = undefined"
              @keydown="navigateTrend($event, index)"
            >
              <title>{{ day.key }}：{{ formatTrendValue(day.value) }}</title>
              <rect
                :x="50 + index * barSlot + 2"
                :y="chartPadTop"
                :width="Math.max(16, barSlot - 4)"
                :height="plotHeight"
                rx="4"
                class="chart-hit-area"
              />
              <rect
                v-if="day.value != null && day.value > 0"
                :x="50 + index * barSlot + (barSlot - barWidth) / 2"
                :y="chartPadTop + plotHeight - Math.max(3, (day.value / trendMax) * plotHeight)"
                :width="barWidth"
                :height="Math.max(3, (day.value / trendMax) * plotHeight)"
                rx="4"
                class="chart-bar"
              />
              <text
                v-if="trend.length <= 16 || index % 2 === 0 || index === trend.length - 1"
                :x="50 + index * barSlot + barSlot / 2"
                :y="chartHeight - 6"
                text-anchor="middle"
                class="chart-axis-text"
              >{{ day.key.slice(5) }}</text>
            </g>
          </svg>
        </div>
      </section>

      <section v-if="report.models.length" class="monitoring-section" aria-labelledby="monitor-models-title">
        <h2 id="monitor-models-title">按模型统计</h2>
        <RecordTable label="按供应商和模型统计">
          <table class="monitoring-records model-breakdown">
            <thead><tr>
              <th scope="col">模型 / 供应商</th><th scope="col">请求数</th><th scope="col">成功数</th><th scope="col">失败数</th>
              <th scope="col">超时数</th><th scope="col">取消数</th><th scope="col">成功率</th><th scope="col">缓存命中率</th>
              <th scope="col">平均总耗时</th>
            </tr></thead>
            <tbody><tr v-for="item in report.models" :key="JSON.stringify([item.provider, item.model])">
              <td>{{ item.model }}<small>{{ item.provider }}</small></td>
              <td>{{ quantity(item.requests) }}</td><td>{{ quantity(item.completed) }}</td>
              <td :class="{ failed: item.failed > 0 }">{{ quantity(item.failed) }}</td>
              <td :class="{ failed: item.timeouts > 0 }">{{ quantity(item.timeouts) }}</td><td>{{ quantity(item.cancelled) }}</td>
              <td>{{ ratio(item.successRate) }}</td><td>{{ ratio(item.hitRate) }}</td><td>{{ latency(item.durationMs) }}</td>
            </tr></tbody>
          </table>
        </RecordTable>
      </section>
    </template>
    <h2 class="monitoring-section">请求明细</h2>
    <RecordTable label="模型请求明细" :loading="loading">
      <table class="monitoring-records request-details">
        <thead><tr>
          <th scope="col">时间 / 请求 ID</th><th scope="col">供应商 / 模型</th><th scope="col">用途 / 状态</th><th scope="col">渠道 / 轨迹</th>
          <th scope="col">输入</th><th scope="col">命中</th><th scope="col">未命中</th><th scope="col">写入</th>
          <th scope="col">输出</th><th scope="col">首字 / 总耗时</th><th scope="col">节省（USD）</th>
        </tr></thead>
        <tbody><tr v-for="call in report?.items ?? []" :key="call.id">
          <td>{{ dateLabel(call.startedAt) }}<small class="mono" :title="call.requestId">{{ call.requestId }}</small></td>
          <td>{{ call.provider }}<small>{{ call.model }}</small></td>
          <td>
            <div>{{ purposes[call.purpose] }}</div>
            <span class="badge state-dot" :class="{
              green: call.status === 'completed',
              red: call.status === 'failed' || call.status === 'timeout',
              gray: call.status === 'cancelled',
            }">{{ statuses[call.status] }}</span>
          </td>
          <td>{{ call.channel === 'qq' ? 'QQ' : call.channel === 'web' ? '网页' : '历史未标记' }}
            <small v-if="call.traceId">
              <RouterLink class="link trace-link" :to="{ path: '/conversation-traces', query: { turn: call.traceId } }">
                查看轨迹 <ExternalLink :size="11" aria-hidden="true" />
              </RouterLink>
            </small>
          </td>
          <td>{{ quantity(call.inputTokens) }}</td><td>{{ quantity(call.cacheHitTokens) }}</td>
          <td>{{ quantity(call.cacheMissTokens) }}</td><td>{{ quantity(call.cacheWriteTokens) }}</td>
          <td>{{ quantity(call.outputTokens) }}</td><td>{{ latency(call.firstTokenMs) }}<small>{{ latency(call.durationMs) }}</small></td>
          <td>{{ money(call.savingsUsd) }}</td>
        </tr></tbody>
      </table>
      <template #footer>
        <ListState :loading="loading" :error="failure" :empty="!report?.summary.requests" empty-text="所选日期和筛选条件下没有模型请求。" @retry="load(page)" />
        <Pager v-if="report" :number="page" :loading="loading" :has-previous="page > 1" :has-next="page * 30 < report.summary.requests"
          @previous="load(page - 1)" @next="load(page + 1)" />
      </template>
    </RecordTable>
  </section>
</template>

<style scoped>
.quick-ranges {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: var(--control-radius);
  background: var(--surface-subtle);
}
.quick-ranges button {
  border: 0;
  background: transparent;
  color: var(--secondary);
}
.quick-ranges button[aria-pressed="true"] {
  background: var(--surface);
  color: var(--text);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}
.monitoring-filters { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); padding: 14px 16px; }
.monitoring-filter-actions { display: flex; justify-content: flex-end; gap: 8px; }
.monitoring-overview { display: grid; gap: 12px; margin-top: 14px; font-variant-numeric: tabular-nums; }
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 12px;
}
.kpi-card {
  display: grid;
  gap: 6px;
  padding: 15px 16px;
  align-content: start;
}
.kpi-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--secondary);
  font-size: 12.5px;
  font-weight: 550;
}
.kpi-value {
  font-size: 22px;
  line-height: 1.2;
  font-weight: 650;
  letter-spacing: -0.02em;
  overflow-wrap: anywhere;
}
.kpi-sub { font-size: 12px; color: var(--muted); }
.monitoring-detail-strip { padding: 14px 16px; }
.monitoring-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr));
  gap: 10px 16px;
  margin-bottom: 10px;
}
.monitoring-metrics dt, .monitoring-note { color: var(--secondary); font-size: 12.5px; }
.monitoring-metrics dd { margin: 2px 0 0; font-size: 15px; font-weight: 600; }
.successful { color: var(--success-ink); }
.failed { color: var(--danger-ink); }
.monitoring-note { margin: 0; line-height: 1.5; }

.monitoring-trend { padding: 16px 18px; margin-top: 14px; font-variant-numeric: tabular-nums; }
.monitoring-trend header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 16px; margin-bottom: 10px; }
.trend-title-row { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; }
.trend-tooltip-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: var(--pill-radius);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  font-size: 12px;
  color: var(--secondary);
}
.trend-tooltip-pill strong { color: var(--text); }
.trend-metrics { margin-bottom: 0; }
.monitoring-chart { overflow-x: auto; padding-bottom: 4px; }
.trend-svg { display: block; width: 100%; height: 168px; }
.chart-grid-line { stroke: var(--divider); stroke-dasharray: 3 3; stroke-width: 1; }
.chart-axis-text { fill: var(--muted-ink); font-size: 11px; font-variant-numeric: tabular-nums; }
.chart-hit-area { fill: transparent; cursor: pointer; transition: fill 120ms ease; }
.chart-bar-group:hover .chart-hit-area,
.chart-bar-group.active .chart-hit-area,
.chart-bar-group:focus-visible .chart-hit-area { fill: var(--surface-hover); }
.chart-bar { fill: var(--accent); opacity: 0.78; transition: opacity 120ms ease; }
.chart-bar-group:hover .chart-bar,
.chart-bar-group.active .chart-bar,
.chart-bar-group:focus-visible .chart-bar { opacity: 1; }
.chart-bar-group:focus-visible { outline: none; }
.chart-bar-group:focus-visible .chart-hit-area {
  stroke: var(--focus-ring);
  stroke-width: 2;
}

.monitoring-section { margin-top: 22px; font-variant-numeric: tabular-nums; }
.monitoring-section h2, h2.monitoring-section { font-size: 15px; margin: 0 0 10px; }
.monitoring-records { font-variant-numeric: tabular-nums; }
.monitoring-records td { white-space: nowrap; }
.monitoring-records small { max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
.monitoring-records td:first-child small { max-width: 200px; }
.trace-link { display: inline-flex; align-items: center; gap: 3px; }
.model-breakdown td:first-child { white-space: normal; overflow-wrap: anywhere; min-width: 12rem; }
.model-breakdown tbody tr:last-child td { border-bottom: 0; }
.model-breakdown :is(th, td):not(:first-child),
.request-details :is(th, td):nth-child(n+5) { text-align: right; }

@media (max-width: 1240px) {
  .kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 1030px) {
  .monitoring-filters { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 600px) {
  .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .monitoring-filters { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 12px; }
  .monitoring-filter-actions { grid-column: 1 / -1; }
  .monitoring-trend { padding: 14px; }
}
</style>
