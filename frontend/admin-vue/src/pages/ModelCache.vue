<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { Search } from 'lucide-vue-next';
import { adminRequest, dateLabel, errorMessage } from '../api';
import ListState from '../components/ListState.vue';
import PageHeading from '../components/PageHeading.vue';
import Pager from '../components/Pager.vue';
import RecordTable from '../components/RecordTable.vue';

interface Totals {
  requests: number;
  sessions: number;
  costUsd: number | null;
  durationMs: number | null;
  completed: number;
  failures: number;
  outputTokens: number | null;
  inputTokens: number | null;
  cacheHitTokens: number | null;
  cacheReported: number;
  cacheKnownInputTokens: number | null;
  hitRate: number | null;
  savingsUsd: number | null;
  priceReported: number;
  firstTokenMs: number | null;
}

interface Call {
  channel: string; traceId?: string | null; accountId?: string | null; conversationId?: string | null;
  id: string; requestId: string; startedAt: string; provider: string; model: string; purpose: string; status: string;
  inputTokens: number | null; outputTokens: number | null; cacheHitTokens: number | null; cacheMissTokens: number | null;
  cacheWriteTokens: number | null; savingsUsd: number | null; firstTokenMs: number | null; durationMs: number | null;
}

interface Report {
  summary: Totals;
  days: (Totals & { day: string })[];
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
const ratio = (value: number | null) => value == null ? '未知' : percent.format(value);
const money = (value: number | null) => value == null ? '未知' : dollars.format(value);
const latency = (value: number | null) => value == null ? '—' : number.format(value) + ' ms';

const trend = computed(() => {
  const data = report.value?.days ?? [];
  if (!data.length) return [];
  const days = [];
  const date = new Date(query.get('from') + 'T00:00:00Z');
  const end = new Date(query.get('to') + 'T00:00:00Z');
  const byDate = new Map(data.map((day) => [day.day, day]));
  while (date <= end) {
    const key = date.toISOString().slice(0, 10);
    days.push({ key, rate: byDate.get(key)?.hitRate ?? null });
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return days;
});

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
  <section class="cache-page">
    <PageHeading title="模型缓存" />
    <form class="filters surface cache-filters" @submit.prevent="filter">
      <label>渠道<select v-model="form.channel"><option value="">全部渠道</option><option value="web">网页</option><option value="qq">QQ</option><option value="unknown">历史未标记</option></select></label>
      <label>用户 ID<input v-model.trim="form.accountId" maxlength="256" /></label>
      <label>会话 ID<input v-model.trim="form.conversationId" maxlength="36" /></label>
      <label>结果<select v-model="form.status"><option value="">全部结果</option><option v-for="(label, value) in statuses" :key="value" :value="value">{{ label }}</option></select></label>
      <label>开始日期<input v-model="form.from" type="date" :max="form.to" required /></label>
      <label>结束日期<input v-model="form.to" type="date" :min="form.from" required /></label>
      <label><span id="cache-provider-label">供应商</span><select aria-labelledby="cache-provider-label" v-model="form.provider" @change="form.model = ''">
        <option value="">全部供应商</option>
        <option v-if="form.provider && !providers.includes(form.provider)" :value="form.provider">{{ form.provider }}</option>
        <option v-for="provider in providers" :key="provider">{{ provider }}</option>
      </select></label>
      <label><span id="cache-model-label">模型</span><select aria-labelledby="cache-model-label" v-model="form.model">
        <option value="">全部模型</option>
        <option v-if="form.model && !models.includes(form.model)" :value="form.model">{{ form.model }}</option>
        <option v-for="model in models" :key="model">{{ model }}</option>
      </select></label>
      <label><span id="cache-purpose-label">调用用途</span><select aria-labelledby="cache-purpose-label" v-model="form.purpose">
        <option value="">全部用途</option>
        <option v-for="(label, value) in purposes" :key="value" :value="value">{{ label }}</option>
      </select></label>
      <button class="primary" type="submit" :disabled="loading"><Search :size="16" aria-hidden="true" />查询</button>
    </form>
    <section v-if="report?.summary.requests" class="surface cache-overview" aria-labelledby="cache-trend-title">
      <dl class="cache-totals">
        <div><dt>会话数</dt><dd>{{ quantity(report.summary.sessions) }}</dd></div>
        <div><dt>请求数</dt><dd>{{ quantity(report.summary.requests) }}</dd></div>
        <div><dt>成功 / 失败或超时</dt><dd>{{ quantity(report.summary.completed) }} / {{ quantity(report.summary.failures) }}</dd></div>
        <div><dt>输出 Token</dt><dd>{{ quantity(report.summary.outputTokens) }}</dd></div>
        <div><dt>输入 Token</dt><dd>{{ quantity(report.summary.inputTokens) }}</dd></div>
        <div><dt>缓存命中 Token</dt><dd>{{ quantity(report.summary.cacheHitTokens) }}</dd></div>
        <div><dt>缓存命中率</dt><dd>{{ ratio(report.summary.hitRate) }}</dd></div>
        <div><dt>缓存节省（USD）</dt><dd>{{ money(report.summary.savingsUsd) }}</dd></div>
        <div><dt>费用（USD）</dt><dd>{{ money(report.summary.costUsd) }}</dd></div>
        <div><dt>平均总耗时</dt><dd>{{ latency(report.summary.durationMs) }}</dd></div>
        <div><dt>平均首字延迟</dt><dd>{{ latency(report.summary.firstTokenMs) }}</dd></div>
      </dl>
      <div class="cache-trend">
        <h2 id="cache-trend-title">每日缓存命中率</h2>
        <p class="muted">命中率覆盖 {{ quantity(report.summary.cacheReported) }} / {{ quantity(report.summary.requests) }} 次请求，
          {{ quantity(report.summary.cacheKnownInputTokens) }} 个输入 Token。节省费用按已配置费率的 {{ quantity(report.summary.priceReported) }} 次请求估算。</p>
        <div class="cache-chart" role="group" aria-label="按天排列的命中率">
          <div v-for="day in trend" :key="day.key" class="cache-column">
            <span class="cache-day-value">{{ day.rate == null ? '—' : ratio(day.rate) }}</span>
            <span class="cache-track" aria-hidden="true"><span v-if="day.rate != null" :style="{ height: Math.max(1, day.rate * 100) + '%' }" /></span>
            <time :datetime="day.key">{{ day.key.slice(5) }}</time>
          </div>
        </div>
      </div>
    </section>
    <h2 class="cache-subheading">模型请求</h2>
    <RecordTable label="模型请求缓存用量" :loading="loading">
      <table class="cache-records">
        <thead><tr>
          <th scope="col">时间 / 请求 ID</th><th scope="col">供应商 / 模型</th><th scope="col">用途 / 状态</th><th scope="col">渠道 / 轨迹</th>
          <th scope="col">输入</th><th scope="col">命中</th><th scope="col">未命中</th><th scope="col">写入</th>
          <th scope="col">输出</th><th scope="col">首字 / 总耗时</th><th scope="col">节省（USD）</th>
        </tr></thead>
        <tbody><tr v-for="call in report?.items ?? []" :key="call.id">
          <td>{{ dateLabel(call.startedAt) }}<small :title="call.requestId">{{ call.requestId }}</small></td>
          <td>{{ call.provider }}<small>{{ call.model }}</small></td>
          <td>{{ purposes[call.purpose] }}<small>{{ statuses[call.status] }}</small></td>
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
.cache-filters { grid-template-columns: repeat(auto-fit, minmax(min(100%, 132px), 1fr)); padding: 12px; }
.cache-filters :is(input, select) { width: 100%; min-width: 0; }
.cache-filters button { justify-self: start; }
.cache-overview { margin-top: 16px; overflow: hidden; font-variant-numeric: tabular-nums; }
.cache-totals { display: grid; grid-template-columns: repeat(auto-fit, minmax(138px, 1fr)); margin: 0; padding: 16px; gap: 14px; }
.cache-totals dt { color: var(--secondary); font-size: .8125rem; }
.cache-totals dd { margin: 6px 0 0; font-size: 1.25rem; font-weight: 650; overflow-wrap: anywhere; }
.cache-trend { border-top: 1px solid var(--divider); padding: 16px; }
.cache-trend h2, .cache-subheading { font-size: 1rem; margin: 0; }
.cache-subheading { margin: 20px 0 10px; }
.cache-trend p { font-size: .8125rem; margin: 6px 0 14px; }
.cache-chart { display: flex; gap: 5px; overflow-x: auto; padding-bottom: 5px; }
.cache-column { min-width: 40px; flex: 1 0 40px; max-width: 110px; display: grid; gap: 6px; text-align: center; }
.cache-column time, .cache-day-value { color: var(--secondary); font-size: .75rem; }
.cache-track { height: 90px; background: var(--rail); display: flex; align-items: flex-end; }
.cache-track span { background: var(--accent); width: 100%; }
.cache-records { font-variant-numeric: tabular-nums; }
.cache-records td { white-space: nowrap; }
.cache-records small { display: block; max-width: 220px; overflow: hidden; text-overflow: ellipsis; color: var(--secondary); margin-top: 3px; }
.cache-records :is(th, td):nth-child(n+5) { text-align: right; }
</style>
