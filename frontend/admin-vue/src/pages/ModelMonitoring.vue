<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { Search } from 'lucide-vue-next';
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

const purposes: Record<string, string> = { answer: '主回答', intent: '意图识别', summary: '上下文压缩', vision: '视觉理解', ocr: 'OCR', title: '会话标题', skill_analysis: '技能分析' };
const statuses: Record<string, string> = { completed: '成功', failed: '失败', cancelled: '已取消', timeout: '超时' };
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const localDate = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
const weekAgo = new Date();
weekAgo.setDate(weekAgo.getDate() - 6);
const form = ref({ from: localDate.format(weekAgo), to: localDate.format(new Date()), provider: '', model: '', purpose: '', channel: '', status: '', accountId: '', conversationId: '' });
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
    <PageHeading title="模型监测" />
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
        <label>用户 ID<input v-model.trim="form.accountId" name="accountId" spellcheck="false" maxlength="256" /></label>
        <label>会话 ID<input v-model.trim="form.conversationId" name="conversationId" spellcheck="false" maxlength="36" /></label>
        <button class="primary" type="submit" :disabled="loading"><Search :size="16" aria-hidden="true" />查询</button>
      </form>
    </FilterToolbar>
    <template v-if="report">
      <section class="surface monitoring-overview" aria-labelledby="monitor-overview-title">
        <h2 id="monitor-overview-title">请求概览</h2>
        <dl class="monitoring-metrics">
          <div><dt>请求数</dt><dd>{{ quantity(report.summary.requests) }}</dd></div>
          <div><dt>成功数</dt><dd class="successful">{{ quantity(report.summary.completed) }}</dd></div>
          <div><dt>失败数</dt><dd :class="{ failed: report.summary.failed > 0 }">{{ quantity(report.summary.failed) }}</dd></div>
          <div><dt>超时数</dt><dd :class="{ failed: report.summary.timeouts > 0 }">{{ quantity(report.summary.timeouts) }}</dd></div>
          <div><dt>取消数</dt><dd>{{ quantity(report.summary.cancelled) }}</dd></div>
          <div><dt>成功率</dt><dd>{{ ratio(report.summary.successRate) }}</dd></div>
          <div><dt>缓存命中率</dt><dd>{{ ratio(report.summary.hitRate) }}</dd></div>
        </dl>
        <p class="monitoring-note">成功率按全部请求计算。缓存命中率按有缓存数据的输入 Token 计算，覆盖 {{ quantity(report.summary.cacheReported) }} / {{ quantity(report.summary.requests) }} 次请求<span v-if="report.summary.cacheKnownInputTokens != null">、{{ quantity(report.summary.cacheKnownInputTokens) }} 个输入 Token</span>。</p>
        <dl v-if="report.summary.requests" class="monitoring-metrics monitoring-secondary">
          <div><dt>平均总耗时</dt><dd>{{ latency(report.summary.durationMs) }}</dd></div>
          <div><dt>平均首字延迟</dt><dd>{{ latency(report.summary.firstTokenMs) }}</dd></div>
          <div><dt>会话数</dt><dd>{{ quantity(report.summary.sessions) }}</dd></div>
          <div><dt>输入 Token</dt><dd>{{ quantity(report.summary.inputTokens) }}</dd></div>
          <div><dt>输出 Token</dt><dd>{{ quantity(report.summary.outputTokens) }}</dd></div>
          <div><dt>缓存命中 Token</dt><dd>{{ quantity(report.summary.cacheHitTokens) }}</dd></div>
          <div><dt>估算费用</dt><dd>{{ money(report.summary.costUsd) }}</dd></div>
          <div><dt>估算缓存节省</dt><dd>{{ money(report.summary.savingsUsd) }}</dd></div>
        </dl>
        <p v-if="report.summary.priceReported" class="monitoring-note">缓存节省按有费率数据的 {{ quantity(report.summary.priceReported) }} 次请求估算。</p>
      </section>
      <section v-if="trend.length" class="surface monitoring-trend" aria-labelledby="monitor-trend-title">
        <header>
          <h2 id="monitor-trend-title">每日趋势</h2>
          <div class="trend-metrics" role="group" aria-label="趋势指标">
            <button v-for="(label, metric) in trendMetrics" :key="metric" type="button"
              :aria-pressed="trendMetric === metric" @click="trendMetric = metric">{{ label }}</button>
          </div>
        </header>
        <div class="monitoring-chart" role="region" tabindex="0" :aria-label="'每日' + trendMetrics[trendMetric]">
          <div v-for="day in trend" :key="day.key" class="chart-column">
            <span>{{ trendMetric === 'requests' ? quantity(day.value) : ratio(day.value) }}</span>
            <span class="chart-track" aria-hidden="true"><span v-if="day.value" :style="{ height: day.value / trendMax * 100 + '%' }" /></span>
            <time :datetime="day.key">{{ day.key.slice(5) }}</time>
          </div>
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
          <td>{{ dateLabel(call.startedAt) }}<small :title="call.requestId">{{ call.requestId }}</small></td>
          <td>{{ call.provider }}<small>{{ call.model }}</small></td>
          <td>{{ purposes[call.purpose] }}<small class="badge" :class="{
            green: call.status === 'completed', red: call.status === 'failed' || call.status === 'timeout',
          }">{{ statuses[call.status] }}</small></td>
          <td>{{ call.channel === 'qq' ? 'QQ' : call.channel === 'web' ? '网页' : '历史未标记' }}
            <small v-if="call.traceId"><RouterLink class="link" :to="{ path: '/conversation-traces', query: { turn: call.traceId } }">查看轨迹</RouterLink></small>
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
.monitoring-filters { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); padding: 13px 14px; }
.monitoring-filters button { justify-self: end; }
.monitoring-overview, .monitoring-trend { padding: 16px; margin-top: 16px; }
.monitoring-overview, .monitoring-chart, .monitoring-records { font-variant-numeric: tabular-nums; }
.monitoring-overview h2, .monitoring-trend h2, .monitoring-section { font-size: 1rem; margin: 0; }
.monitoring-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 108px), 1fr));
  gap: 12px 16px;
  margin: 12px 0 0;
}
.monitoring-metrics dt, .monitoring-note { color: var(--secondary); font-size: .8125rem; }
.monitoring-metrics dd { margin: 3px 0 0; font-size: 1.375rem; font-weight: 650; overflow-wrap: anywhere; }
.monitoring-metrics .successful { color: var(--success-ink); }
.failed { color: var(--danger-ink); }
.monitoring-note { margin: 12px 0 0; }
.monitoring-secondary { border-top: 1px solid var(--divider); padding-top: 12px; }
.monitoring-secondary dd { font-size: 1rem; }
.monitoring-trend header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 16px; }
.trend-metrics { display: flex; flex-wrap: wrap; gap: 6px; }
.trend-metrics button { font-size: .8125rem; }
.trend-metrics button[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-hover); border-color: var(--accent); }
.monitoring-chart { display: flex; gap: 6px; overflow-x: auto; margin-top: 12px; padding-bottom: 4px; }
.chart-column { flex: 1 0 44px; display: grid; gap: 5px; text-align: center; color: var(--secondary); font-size: .75rem; }
.chart-track { height: 76px; width: 100%; max-width: 54px; justify-self: center; background: var(--rail); display: flex; align-items: flex-end; overflow: hidden; }
.chart-track span { background: var(--accent); width: 100%; min-height: 1px; }
.monitoring-section { margin-top: 20px; }
.monitoring-section h2 { font-size: inherit; margin: 0 0 8px; }
h2.monitoring-section { margin-bottom: 8px; }
.monitoring-records td { white-space: nowrap; }
.monitoring-records small { max-width: 220px; overflow: hidden; text-overflow: ellipsis; }
.monitoring-records td:first-child small { max-width: 200px; }
.model-breakdown td:first-child { white-space: normal; overflow-wrap: anywhere; min-width: 12rem; }
.model-breakdown tbody tr:last-child td { border-bottom: 0; }
.model-breakdown :is(th, td):not(:first-child),
.request-details :is(th, td):nth-child(n+5) { text-align: right; }
@media (max-width: 1030px) {
  .monitoring-filters { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 600px) {
  .monitoring-filters { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 10px; }
  .monitoring-overview, .monitoring-trend { padding: 12px; }
}
</style>
