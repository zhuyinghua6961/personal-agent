<script setup lang="ts">
import { computed, onMounted, ref, toRaw } from 'vue';
import { api } from '../../session';
import { dateLabel, errorMessage, payload } from '../../api';
import Modal from '../../components/Modal.vue';
import Feedback from '../../components/Feedback.vue';
import { priceFields, priceKeys, pricePattern, root, usageFormats, type BillingPrice, type Draft, type UsageFormat } from './contracts';

type Source = { providerId: string; modelId: string; usageFormat: UsageFormat; automatic: boolean; upstreamModel?: string };
type Config = { hours: number; automatic: boolean; usdRate: string; mappings: Record<string, Source> };
type State = {
  settings: { revision: number; config: Config; rateUpdatedAt: string | null; nextAt: string | null; running: boolean };
  runs: { id: string; actorId: string | null; startedAt: string; finishedAt: string | null; failure: string | null }[];
  candidates: { id: string; modelId: string; draftRevision: number; fetchedAt: string; appliedAt: string | null;
    details: { source: Source; previous: BillingPrice | null; price: BillingPrice | null; original: Record<string, string>;
      failure?: string; usdRate: string; upstreamModel: string; rateUpdatedAt: string | null } }[];
};
const props = defineProps<{ revision: number; currency: string; initialModel?: string; models: { id: string; name: string; upstream: string }[] }>();
const emit = defineEmits<{ close: []; applied: [draft: Draft] }>();
const path = root + '/price-sync';
const state = ref<State>();
const config = ref<Config>();
const editing = ref(props.initialModel ?? '');
const search = ref('');
const selected = ref(new Set<string>());
const busy = ref(false);
const error = ref('');
const notice = ref('');
const operationId = ref('');
const originalKeys = ['input', 'cache_read', 'cache_write', 'output'];
const messages: Record<string, string> = {
  PRICE_MISSING: '目录缺少必需价格', EXCHANGE_RATE_REQUIRED: '请设置美元换算汇率', COMPLEX_PRICE: '目录使用了需要人工定价的计价规则',
  PRICE_OUT_OF_RANGE: '换算价格超出范围', DRAFT_MODEL_REMOVED: '草稿中的模型已移除', CATALOG_MODEL_MISSING: '目录中找不到供应商或模型',
  DRAFT_MODEL_ROUTE_CHANGED: '上游模型已变更，请重新确认目录映射',
  CATALOG_UNAVAILABLE: '暂时无法读取 models.dev 目录', SETTINGS_CHANGED: '同步期间配置已更新', INTERRUPTED: '同步中断',
};
const modelIds = new Set(props.models.map((model) => model.id));
const rows = computed(() => props.models.filter(({ id, name, upstream }) =>
  (id + ' ' + name + ' ' + upstream).toLowerCase().includes(search.value.trim().toLowerCase())));
const persisted = computed(() => state.value?.settings.config.mappings ?? {});
const candidates = computed(() => new Map((state.value?.candidates ?? []).map((item) => [item.modelId, item])));
const mapping = computed(() => config.value?.mappings[editing.value]);
const currentUpstream = computed(() => props.models.find(({ id }) => id === editing.value)?.upstream);
const selectedCandidates = computed(() => [...selected.value].map((id) => candidates.value.get(id)).filter((item) =>
  item?.details.price && item.draftRevision === props.revision && !item.appliedAt && differs(item.details.previous, item.details.price)));
const configurationChanged = computed(() => JSON.stringify(config.value) !== JSON.stringify(state.value?.settings.config)
  && JSON.stringify(config.value) !== savedConfig.value);
const savedConfig = ref('');
function differs(previous: BillingPrice | null, price: BillingPrice) {
  return !previous || price.usageFormat !== previous.usageFormat || price.currency !== previous.currency ||
    priceKeys.some((key) => Number(price[key]) !== Number(previous[key]));
}
function adopt(value: State, replace: boolean) {
  state.value = value;
  if (replace) {
    config.value = structuredClone(toRaw(value.settings.config));
    if (config.value) {
      for (const id in config.value.mappings) if (!modelIds.has(id)) delete config.value.mappings[id];
    }
    savedConfig.value = JSON.stringify(config.value);
  }
  selected.value = new Set([...selected.value].filter((id) => id in value.settings.config.mappings));
}
async function perform(action: () => Promise<void>) {
  busy.value = true; error.value = ''; notice.value = '';
  try { await action(); } catch (failure) { error.value = errorMessage(failure); }
  finally { busy.value = false; }
}
function load() {
  return perform(async () => {
    adopt(await api<State>(path), true);
    if (props.initialModel && props.initialModel in persisted.value) selected.value.add(props.initialModel);
  });
}
onMounted(load);
function addMapping() {
  if (!config.value || !editing.value) return;
  config.value.mappings[editing.value] = { providerId: '', modelId: currentUpstream.value ?? '', upstreamModel: currentUpstream.value,
    usageFormat: 'cache-read', automatic: false };
}
function removeMapping() {
  if (config.value) delete config.value.mappings[editing.value];
}
function save() {
  void perform(async () => {
    adopt(await api<State>(path, payload('PUT', { revision: state.value?.settings.revision, config: config.value })), true);
    if (editing.value in persisted.value) selected.value.add(editing.value);
    notice.value = '同步设置已保存。';
  });
}
function run() {
  void perform(async () => {
    const result = await api<State>(path + '/runs', payload('POST', { modelIds: [...selected.value] }));
    adopt(result, false);
    const failure = result.runs[0]?.failure;
    if (failure) error.value = messages[failure] ?? failure;
    else notice.value = '已读取目录。请核对候选价格。';
  });
}
function apply() {
  void perform(async () => {
    if (!operationId.value) operationId.value = crypto.randomUUID();
    const draft = await api<Draft>(path + '/apply', {
      ...payload('POST', { revision: props.revision, candidateIds: selectedCandidates.value.map((item) => item!.id) }),
      headers: { 'Idempotency-Key': operationId.value },
    });
    emit('applied', draft);
  });
}
</script>

<template>
  <Modal title="models.dev 价格同步" :busy="busy" @close="emit('close')">
    <Feedback :error="error" :notice="notice" />
    <button v-if="!state && !busy" type="button" @click="load">重试加载</button>
    <p v-if="busy" role="status" class="muted">正在处理…</p>
    <template v-if="state && config">
      <form class="stack-form sync-settings" @submit.prevent="save">
        <fieldset :disabled="busy" class="stack-form">
          <legend>自动同步和换算</legend>
          <label class="checkbox-row"><input v-model="config.automatic" type="checkbox" />启用定期同步</label>
          <label>周期（小时）<input v-model.number="config.hours" type="number" min="1" max="168" required /></label>
          <label v-if="currency !== 'USD'">1 USD 兑换 {{ currency }}<input v-model.trim="config.usdRate" :pattern="pricePattern" inputmode="decimal" /></label>
          <small class="muted">下次运行 {{ dateLabel(state.settings.nextAt) }}</small>
        </fieldset>
        <fieldset :disabled="busy" class="stack-form">
          <legend>目录映射</legend>
          <label>草稿模型<select v-model="editing">
            <option value="">选择模型</option><option v-for="model in models" :key="model.id" :value="model.id">{{ model.name }} · {{ model.id }}</option>
          </select></label>
          <template v-if="mapping">
            <label>models.dev 供应商 ID<input v-model.trim="mapping.providerId" required maxlength="200" placeholder="openai" /></label>
            <label>models.dev 模型 ID<input v-model.trim="mapping.modelId" required maxlength="200" /></label>
            <label>供应商用量口径<select v-model="mapping.usageFormat">
              <option v-for="(label, key) in usageFormats" :key="key" :value="key">{{ label }}</option>
            </select></label>
            <label class="checkbox-row"><input v-model="mapping.automatic" type="checkbox" />定期同步此模型</label>
            <p v-if="mapping.upstreamModel && mapping.upstreamModel !== currentUpstream" class="muted">
              上游模型由 {{ mapping.upstreamModel }} 变更为 {{ currentUpstream }}。
              <button type="button" @click="mapping.upstreamModel = currentUpstream">确认使用当前上游模型</button>
            </p>
            <button type="button" @click="removeMapping">移除映射</button>
          </template>
          <button v-else-if="editing" type="button" @click="addMapping">添加映射</button>
        </fieldset>
        <button type="submit" :disabled="busy || !configurationChanged">保存同步设置</button>
      </form>
      <div class="sync-history">
        <template v-if="state.runs.length">
          <h3>最近运行</h3>
          <ul><li v-for="entry in state.runs.slice(0, 4)" :key="entry.id">{{ dateLabel(entry.startedAt) }} · {{ entry.actorId ? '手动' : '自动' }} ·
            {{ entry.failure ? messages[entry.failure] ?? entry.failure : entry.finishedAt ? '已完成' : '处理中' }}</li></ul>
        </template>
        <button type="button" :disabled="busy || configurationChanged" @click="load">刷新结果</button>
      </div>
      <label class="sync-search">搜索已映射模型<input v-model="search" type="search" data-initial-focus /></label>
      <div v-for="row in rows.filter(({ id }) => id in persisted)" :key="row.id" class="sync-row">
        <label class="checkbox-row">
          <input v-model="selected" type="checkbox" :value="row.id" :disabled="busy" @change="operationId = ''" />
          <span>{{ row.name }} <small class="muted">{{ row.id }}</small></span>
        </label>
        <template v-for="item in candidates.has(row.id) ? [candidates.get(row.id)!] : []" :key="item.id">
          <small class="muted">{{ item.details.source.providerId }} / {{ item.details.source.modelId }} · {{ dateLabel(item.fetchedAt) }}</small>
          <p v-if="item.details.failure" class="muted">{{ messages[item.details.failure] ?? item.details.failure }}</p>
          <template v-else-if="item.details.price">
            <p class="muted" v-if="item.appliedAt">已应用到草稿</p>
            <p class="muted" v-else-if="item.draftRevision !== revision">草稿已更新，请重新同步。</p>
            <p class="muted" v-else-if="!differs(item.details.previous, item.details.price)">与草稿一致</p>
            <details>
              <summary>查看每百万 token 的价格差异</summary>
              <small>汇率 1 USD = {{ item.details.usdRate }} {{ currency }} · {{ dateLabel(item.details.rateUpdatedAt) }}</small>
              <div class="table-scroll" tabindex="0" role="region" aria-label="价格差异">
                <table><thead><tr><th>类别</th><th>原价 USD</th><th>草稿 {{ currency }}</th><th>候选 {{ currency }}</th></tr></thead>
                  <tbody><tr v-for="(key, index) in priceKeys" :key="key">
                    <td>{{ priceFields[key] }}</td><td>{{ item.details.original[originalKeys[index]] ?? '未知' }}</td>
                    <td>{{ item.details.previous?.[key] ?? '—' }}</td><td>{{ item.details.price[key] }}</td>
                  </tr></tbody>
                </table>
              </div>
            </details>
          </template>
        </template>
      </div>
      <p v-if="!rows.some(({ id }) => id in persisted)" class="muted">没有符合条件的已映射模型。</p>
    </template>
    <template #footer>
      <div class="form-actions sync-actions">
        <span aria-live="polite">已选 {{ selected.size }} 个模型</span>
        <button type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button type="button" :disabled="busy || configurationChanged || !selected.size" @click="run">同步所选</button>
        <button type="button" class="primary" :disabled="busy || configurationChanged || !selectedCandidates.length" @click="apply">
          确认应用 {{ selectedCandidates.length }} 项到草稿
        </button>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.sync-settings fieldset { min-inline-size: 0; padding: 0.75rem; border: 1px solid var(--line, #d5d9df); }
.sync-settings button { justify-self: start; }
.sync-search { display: grid; gap: 0.35rem; margin: 0.85rem 0; }
.sync-row { padding: 0.65rem 0; border-top: 1px solid var(--line, #d5d9df); overflow-wrap: anywhere; }
.sync-history { margin-top: 0.75rem; }
.sync-history ul { padding-left: 1.25rem; }
.sync-actions { flex-wrap: wrap; }
</style>
