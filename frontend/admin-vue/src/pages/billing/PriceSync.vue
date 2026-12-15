<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue';
import { RefreshCw, Save } from 'lucide-vue-next';
import { api, account } from '../../session';
import { dateLabel, errorMessage, payload } from '../../api';
import Feedback from '../../components/Feedback.vue';
import ListState from '../../components/ListState.vue';
import PageHeading from '../../components/PageHeading.vue';
import BillingTabs from './BillingTabs.vue';
import PriceSourcePicker from './PriceSourcePicker.vue';
import { displayRate, priceFields, priceKeys, priceSyncFailures, type CatalogPriceSource, type SyncedPrice } from '../models/contracts';

interface State {
  currency: string;
  usdRate: number;
  settings: { revision: number; config: { automatic: boolean; hours: number }; nextAt: string | null; running: boolean };
  latest: { id: string; manual: boolean; finishedAt: string; failure: string | null; models: SyncedPrice[] } | null;
}
const path = '/v1/admin/billing/price-sync';
const wallet = computed(() => account.value?.billing?.wallet === true);
const state = ref<State>();
const sourceRow = ref<SyncedPrice>();
let sourceTrigger: HTMLElement | undefined;
const automatic = ref(false);
const hours = ref(24);
const error = ref('');
const notice = ref('');
const action = ref<'load' | 'sync' | 'save'>();
const controller = new AbortController();
const dirty = computed(() => !!state.value &&
  (state.value.settings.config.automatic !== automatic.value || state.value.settings.config.hours !== hours.value));
const rows = computed(() => state.value?.latest?.models ?? []);
const changed = computed(() => rows.value.filter(({ changed }) => changed).length);
const failed = computed(() => rows.value.filter(({ failure }) => failure).length);

async function perform(operation: NonNullable<typeof action.value>) {
  if (!wallet.value || action.value) return;
  action.value = operation;
  error.value = '';
  notice.value = '';
  const keepInput = dirty.value && operation === 'sync';
  const options = operation === 'save' ? payload('PUT', {
    revision: state.value?.settings.revision, automatic: automatic.value, hours: hours.value,
  }) : operation === 'sync' ? payload('POST', {}) : {};
  try {
    const result = await api<State>(path + (operation === 'sync' ? '/runs' : ''), { ...options, signal: controller.signal });
    state.value = result;
    if (!keepInput) {
      automatic.value = result.settings.config.automatic;
      hours.value = result.settings.config.hours;
    }
    if (operation === 'save') notice.value = '同步设置已保存。';
    if (operation === 'sync' && !result.latest?.failure) notice.value = '已完成全量同步。';
  } catch (failure) {
    if (!controller.signal.aborted) error.value = errorMessage(failure);
  } finally {
    action.value = undefined;
  }
}
function openSource(row: SyncedPrice, event: MouseEvent) {
  sourceTrigger = event.currentTarget as HTMLElement;
  sourceRow.value = row;
}

function closeSource() {
  sourceRow.value = undefined;
  void nextTick(() => sourceTrigger?.focus());
}

function saveSource(source?: CatalogPriceSource) {
  if (sourceRow.value) sourceRow.value.selectedSource = source;
  closeSource();
  notice.value = source ? '已保存价格来源。立即同步或等待下次定时同步即可更新价格。' : '已恢复自动匹配，将在下次同步时重新匹配。';
}

onMounted(() => void perform('load'));
onUnmounted(() => controller.abort());
</script>

<template>
  <section>
    <PageHeading title="计费" />
    <BillingTabs current="prices" />
    <p v-if="!wallet" class="muted">部署启用 CNY 钱包后可以同步模型价格。</p>
    <template v-else>
      <Feedback v-if="state" :error="error" :notice="notice" />
      <ListState v-if="!state" :loading="action === 'load'" :error="error" :empty="false" empty-text="" @retry="perform('load')" />
      <template v-if="state">
        <section class="surface sync-panel">
          <header class="sync-heading">
            <div><h2>模型价格同步</h2><p class="muted">从 models.dev 自动匹配全部已添加模型，成功后更新计费价格。</p></div>
            <button class="primary" type="button" :disabled="!!action || state.settings.running" @click="perform('sync')">
              <RefreshCw :size="15" :class="{ spin: action === 'sync' }" aria-hidden="true" />{{ action === 'sync' ? '正在同步全部模型…' : '立即同步全部模型' }}
            </button>
          </header>
          <dl class="sync-facts">
            <div><dt>价格来源</dt><dd>models.dev</dd></div>
            <div><dt>计费单位</dt><dd>{{ state.currency }} / 百万 token</dd></div>
            <div><dt>固定汇率</dt><dd class="mono">1 USD = {{ state.usdRate }} {{ state.currency }}</dd></div>
          </dl>
          <form class="sync-schedule" @submit.prevent="perform('save')">
            <label class="switch-row">
              <input v-model="automatic" type="checkbox" role="switch" :disabled="!!action">
              定时同步
            </label>
            <label class="schedule-field">同步周期（小时）
              <input v-model.number="hours" type="number" min="1" max="168" required :disabled="!!action || !automatic">
            </label>
            <div><small class="muted">下次同步</small><p class="date-cell">{{ dateLabel(state.settings.nextAt) }}</p></div>
            <button type="submit" :disabled="!!action || !dirty"><Save :size="15" aria-hidden="true" />保存设置</button>
          </form>
          <div v-if="state.settings.running && !action" class="sync-wait">
            <span class="badge amber state-dot" role="status">同步进行中</span>
            <button type="button" class="compact" @click="perform('load')"><RefreshCw :size="14" aria-hidden="true" />刷新结果</button>
          </div>
        </section>
        <section class="surface sync-panel">
          <header class="sync-heading">
            <div><h2>最近一次全量同步</h2>
              <p v-if="state.latest" class="muted">{{ dateLabel(state.latest.finishedAt) }} · {{ state.latest.manual ? '手动同步' : '定时同步' }}</p>
            </div>
            <div v-if="state.latest && !state.latest.failure" class="sync-counts">
              <span class="badge gray">{{ rows.length }} 个模型</span>
              <span class="badge green">{{ changed }} 个已更新</span>
              <span v-if="failed" class="badge amber">{{ failed }} 个需处理</span>
            </div>
          </header>
          <p v-if="!state.latest" class="sync-empty muted">暂无同步记录。</p>
          <p v-else-if="state.latest.failure" class="sync-empty sync-warning" role="status">{{ priceSyncFailures[state.latest.failure] ?? state.latest.failure }}。继续使用已生效的价格。</p>
          <p v-else-if="!rows.length" class="sync-empty muted">暂无已添加的模型。</p>
          <div v-else class="table-scroll" role="region" aria-label="模型价格同步结果" tabindex="0">
            <table class="sync-table">
              <thead><tr><th scope="col">模型</th><th scope="col">匹配的目录模型</th><th v-for="key in priceKeys" :key="key" scope="col">{{ priceFields[key] }}</th><th scope="col">同步结果</th></tr></thead>
              <tbody><tr v-for="row in rows" :key="row.modelId + '/' + row.upstreamModel + '/' + !!row.draftOnly">
                <td><strong>{{ row.name }}</strong><small class="mono">{{ row.modelId }}</small><small v-if="row.draftOnly">草稿模型</small></td>
                <td class="mono">{{ row.source ? row.source.providerId + '/' + row.source.modelId : '—' }}</td>
                <td v-for="key in priceKeys" :key="key" class="sync-rate mono">{{ displayRate(row.price, key) }}</td>
                <td>
                  <span class="badge state-dot" :class="row.failure ? 'amber' : 'green'">
                    {{ row.failure ? priceSyncFailures[row.failure] ?? row.failure : row.draftOnly ? '已写入草稿' : row.changed ? '已生效' : '价格一致' }}
                  </span>
                  <small v-if="row.failure">{{ row.price ? '保留原价' : '暂无可用售价' }}</small>
                  <small v-if="row.selectedSource && (row.selectedSource.providerId !== row.source?.providerId || row.selectedSource.modelId !== row.source?.modelId)">
                    已选 {{ row.selectedSource.providerId }} / {{ row.selectedSource.modelId }}，待同步
                  </small>
                  <small v-if="row.failure === 'CATALOG_MODEL_AMBIGUOUS' && !row.choiceId">重新同步后可选择报价来源。</small>
                  <button v-if="row.choiceId && (row.options?.length || row.selectedSource)" class="compact pick-source" type="button"
                    :disabled="!!action || state.settings.running" @click="openSource(row, $event)">{{ row.selectedSource ? '更换价格来源' : '选择价格来源' }}</button>
                </td>
              </tr></tbody>
            </table>
          </div>
          <p v-if="rows.length" class="sync-empty muted">价格单位为 {{ state.currency }} / 百万 token。— 表示暂无该项报价。</p>
        </section>
      </template>
    </template>
    <PriceSourcePicker v-if="sourceRow" :row="sourceRow" @close="closeSource" @saved="saveSource" />
  </section>
</template>

<style scoped>
h2, p, dl, dd { margin: 0; }
h2 { font-size: 15.5px; }
.sync-panel { margin-bottom: 16px; overflow: hidden; }
.sync-heading, .sync-counts, .sync-wait, .switch-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
.sync-heading { justify-content: space-between; padding: 16px 18px; }
.sync-heading p { margin-top: 4px; }
.sync-facts, .sync-schedule { display: grid; gap: 10px 14px; }
.sync-facts {
  grid-template-columns: repeat(3, 1fr);
  margin: 0 18px;
  padding: 12px 14px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--control-radius);
}
.sync-schedule { grid-template-columns: 1fr 1fr 1fr auto; align-items: end; padding: 14px 18px 16px; }
.sync-schedule input[type=number] { width: min(100%, 9rem); }
.sync-schedule .switch-row { align-self: center; display: flex; font-size: 13.5px; font-weight: 550; }
.switch-row input { accent-color: var(--accent); }
.schedule-field { display: grid; gap: 5px; font-size: 13px; font-weight: 550; }
.sync-facts dt, .sync-heading .muted, .sync-empty, .sync-table small, .sync-counts { font-size: 12.5px; }
.sync-facts dt, small { color: var(--secondary); }
.sync-facts dd { font-weight: 600; margin-top: 2px; }
.sync-table { width: 100%; white-space: nowrap; }
.sync-table small { display: block; }
.pick-source { display: flex; margin-top: .35rem; }
.sync-rate { font-variant-numeric: tabular-nums; }
.sync-empty, .sync-wait { padding: 12px 18px; }
.sync-good { color: var(--success-ink); }
.sync-warning { color: var(--warning-ink); }
@media (max-width: 640px) {
  .sync-facts, .sync-schedule { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
