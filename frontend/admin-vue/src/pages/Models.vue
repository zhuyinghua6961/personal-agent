<script setup lang="ts">
import RecordTable from '../components/RecordTable.vue';
import PageHeading from '../components/PageHeading.vue';
import { onBeforeRouteLeave, useRoute } from 'vue-router';
import { computed, nextTick, onMounted, onUnmounted, ref, shallowReactive, shallowRef, watch } from 'vue';
import { Check, FlaskConical, Pencil, Plus, RefreshCw, RotateCcw, Save, Send, Settings2, Trash2 } from 'lucide-vue-next';
import { ApiError, dateLabel, errorMessage, payload } from '../api';
import { usePage } from '../paging';
import { account, api } from '../session';
import Feedback from '../components/Feedback.vue';
import ListState from '../components/ListState.vue';
import Modal from '../components/Modal.vue';
import Pager from '../components/Pager.vue';
import ModelEditor from './models/ModelEditor.vue';
import ModelPicker from './models/ModelPicker.vue';
import ProviderEditor from './models/ProviderEditor.vue';
import { displayRate, modelKey, priceFields, priceKeys, priceSyncFailures, providerOrigin, root, type CatalogModel, type ConfigState, type Draft, type Model, type Provider, type TestResult, type Version } from './models/contracts';
import { addPurpose, hasPurpose, purposes, removePurpose, type Purpose } from './models/purposes';

const owner = computed(() => account.value?.role === 'owner');
const route = useRoute();
const tabs = { active: '当前配置', draft: '草稿', history: '发布历史' } as const;
const view = ref<keyof typeof tabs>(owner.value ? 'draft' : 'active');
const data = shallowRef<ConfigState>();
const providers = ref<Provider[]>([]);
interface Directory {
  baseUrl: string;
  models: CatalogModel[];
  loading: boolean;
  error?: string;
}
const directories = shallowReactive(new Map<string, Directory>());
const pendingKeys = ref(new Map<string, { origin: string; key: string }>());
const picker = shallowRef<Purpose>();
const selectionError = ref('');
const busy = ref(false);
const loading = ref(true);
const stale = ref(false);
const error = ref('');
const notice = ref('');
const testResult = shallowRef<{ modelId: string; result: TestResult; vision: boolean }>();
const testErrors: Record<string, string> = {
  MODEL_VISION_UNVERIFIED: '模型未能正确识别样图。',
  MODEL_CREDENTIAL_REQUIRED: '请配置供应商 API Key。',
  MODEL_CREDENTIAL_REJECTED: '供应商拒绝了 API Key，请检查密钥及模型访问权限。',
  MODEL_ENDPOINT_NOT_FOUND: '供应商未找到请求的接口或模型，请检查 Base URL 和上游模型 ID。',
  MODEL_PROVIDER_URL_REJECTED: '供应商 Base URL 不符合出站网络设置。',
  MODEL_UPSTREAM_RATE_LIMITED: '供应商限制了请求频率或额度，请检查配额后重试。',
  MODEL_RESPONSE_INCOMPLETE: '供应商返回了不完整的响应，请检查模型及预留输出额度。',
  UPSTREAM_TIMEOUT: '模型调用超时。',
};
const controller = new AbortController();
const versions = usePage<Version>(root + '/versions');
const { items: history, loading: historyLoading, error: historyError, number, hasPrevious, hasNext, previous, next, refresh: refreshHistory } = versions;
const activeVersion = shallowRef<Version>();
watch([history, data], () => {
  const version = history.value.find((entry) => entry.versionId === data.value?.activeVersionId);
  if (version || activeVersion.value?.versionId !== data.value?.activeVersionId) activeVersion.value = version;
});

const copy = (items: Provider[]) => items.map((entry) => ({ ...entry, models: entry.models.map((model) => ({ ...model })) }));
function adopt(state: ConfigState) {
  data.value = state;
  providers.value = copy(state.draft.providers);
  pendingKeys.value.clear();
  for (const [id, directory] of directories) {
    if (!providers.value.some((provider) => provider.id === id && provider.baseUrl === directory.baseUrl)) {
      directories.delete(id);
    }
  }
  stale.value = false;
  testResult.value = undefined;
}
async function load() {
  loading.value = true;
  try {
    adopt(await api<ConfigState>(root, { signal: controller.signal }));
  } finally {
    loading.value = false;
  }
}
async function reload() {
  error.value = '';
  notice.value = '';
  try {
    await load();
    versions.reset();
  } catch (failure) {
    if (!controller.signal.aborted) error.value = errorMessage(failure);
  }
}
onMounted(reload);
onUnmounted(() => controller.abort());

const renderedProviders = computed(() => view.value === 'draft' ? providers.value : data.value?.activeConfig.providers ?? []);
const editable = computed(() => view.value === 'draft' && owner.value);
const dirty = computed(() => !!data.value && (pendingKeys.value.size > 0 ||
  JSON.stringify(providers.value) !== JSON.stringify(data.value.draft.providers)));
function confirmLeaving(event: BeforeUnloadEvent) {
  if (dirty.value) event.preventDefault();
}
watch(dirty, (value) => {
  if (value) window.addEventListener('beforeunload', confirmLeaving);
  else window.removeEventListener('beforeunload', confirmLeaving);
});
onUnmounted(() => window.removeEventListener('beforeunload', confirmLeaving));
onBeforeRouteLeave(() => !dirty.value || window.confirm('草稿有未保存的更改。要离开模型配置吗？'));
const priceDetails = shallowRef<ModelRow>();
let priceTrigger: HTMLElement | undefined;
function openPrice(row: ModelRow, event: MouseEvent) {
  priceTrigger = event.currentTarget as HTMLElement;
  priceDetails.value = row;
}
function closePrice() {
  priceDetails.value = undefined;
  void nextTick(() => priceTrigger?.focus());
}
function syncStatus(row: ModelRow) {
  const status = data.value?.syncedPrices?.[view.value === 'draft' ? 'draft' : 'active'][row.id];
  return status?.upstreamModel === row.model.upstreamModel ? status : undefined;
}
function priceStatus(row: ModelRow) {
  const status = syncStatus(row);
  if (status?.failure) return priceSyncFailures[status.failure] ?? status.failure;
  if (!row.model.billingPrice) return '待同步';
  return view.value === 'draft' ? '草稿价格' : '已生效';
}
const locked = computed(() => busy.value || loading.value || stale.value);
const allModels = computed(() => renderedProviders.value.flatMap((provider) => provider.models.map((model) =>
  ({ provider, model, id: provider.id + '/' + model.id }))));
const groups = computed(() => purposes.map((purpose) => {
  const rows = allModels.value.filter(({ model }) => hasPurpose(model, purpose));
  if (purpose.priority) {
    const key = purpose.key;
    rows.sort((a, b) => a.model[key]! - b.model[key]! || a.id.localeCompare(b.id));
  }
  return { purpose, rows };
}));
const added = computed(() => {
  const purpose = picker.value;
  return new Set(allModels.value.filter(({ model }) => purpose && hasPurpose(model, purpose))
    .map(({ provider, model }) => modelKey({ providerId: provider.id, ...model })));
});
const catalog = computed(() => providers.value.flatMap((entry) => directoryFor(entry)?.models ?? []));
const discovering = computed(() => providers.value.some((entry) => directoryFor(entry)?.loading));

function directoryFor(entry: Provider) {
  const directory = directories.get(entry.id);
  return directory?.baseUrl === entry.baseUrl ? directory : undefined;
}

function hasKey(entry: Provider) {
  if (!editable.value) return entry.hasApiKey;
  const origin = providerOrigin(entry.baseUrl);
  return !!origin && [data.value?.draft.providers, data.value?.activeConfig.providers].some((entries) =>
    entries?.some((item) => item.id === entry.id && item.hasApiKey && providerOrigin(item.baseUrl) === origin));
}

async function discover(entry: Provider) {
  const current = data.value;
  const previous = directoryFor(entry);
  if (!current || !editable.value || previous?.loading) return;
  const { id, baseUrl } = entry;
  const key = pendingKeys.value.get(id)?.key;
  const request: Directory = { baseUrl, models: previous?.models ?? [], loading: true };
  directories.set(id, request);
  try {
    const { models, names } = await api<{ models: string[]; names?: Record<string, string> }>(root + '/draft/discover', {
      ...payload('POST', { revision: current.draft.revision, providerId: id, baseUrl, ...(key && { apiKey: key }) }),
      signal: controller.signal,
    });
    if (directories.get(id) !== request) return;
    directories.set(id, { baseUrl, loading: false, models: models.map((upstreamModel) => ({
      providerId: id, upstreamModel, name: names && Object.hasOwn(names, upstreamModel) ? names[upstreamModel] : upstreamModel,
    })) });
  } catch (failure) {
    if (controller.signal.aborted || directories.get(id) !== request) return;
    directories.set(id, { ...request, loading: false, error: errorMessage(failure) });
  }
}
watch([editable, data, loading], () => {
  if (!editable.value || loading.value) return;
  for (const entry of providers.value) {
    if (hasKey(entry) && !directoryFor(entry)) void discover(entry);
  }
});

type Operation = { kind: 'publish' | 'rollback' | 'remove-provider' | 'discard'; id?: string };
const operation = shallowRef<Operation>();
const draftStatus = ref<HTMLElement>();
const operationError = ref('');
const reason = ref('');
type ModelRow = typeof allModels.value[number];
const modelEditor = shallowRef<{ row: ModelRow; purpose: Purpose }>();
const providerEditor = shallowRef<{ provider?: Provider }>();
const operationTitles = {
  publish: '发布配置', rollback: '回滚版本', 'remove-provider': '移除供应商', discard: '放弃更改',
};
function open(next: Operation) {
  if (locked.value) return;
  operationError.value = '';
  reason.value = '';
  operation.value = next;
}

function stageProvider(entry: Provider, key: string) {
  const index = providers.value.findIndex(({ id }) => id === entry.id);
  const previous = providers.value[index];
  const origin = providerOrigin(entry.baseUrl);
  if (key) pendingKeys.value.set(entry.id, { origin, key });
  else if (pendingKeys.value.get(entry.id)?.origin !== origin) pendingKeys.value.delete(entry.id);
  if (index === -1) providers.value.push(entry);
  else providers.value.splice(index, 1, entry);
  providerEditor.value = undefined;
  testResult.value = undefined;

  if (previous?.baseUrl !== entry.baseUrl || key) {
    const cached = directoryFor(entry);
    directories.delete(entry.id);
    if (cached) directories.set(entry.id, { ...cached, loading: false });
    if (key || pendingKeys.value.has(entry.id) || hasKey(entry)) void discover(entry);
  }
}

function openPicker(purpose: Purpose) {
  selectionError.value = '';
  picker.value = purpose;
}

function stageSelection(selections: CatalogModel[], keepOpen = false) {
  const purpose = picker.value;
  if (!purpose || locked.value) return;
  const changes = new Map<string, Model[]>();
  const priorityKey = purpose.priority ? purpose.key : undefined;
  let priority = priorityKey ? allModels.value.reduce((max, { model }) => Math.max(max, model[priorityKey] ?? 0), 0) : 0;
  for (const selection of selections) {
    const entry = providers.value.find(({ id }) => id === selection.providerId);
    if (!entry) continue;
    const models = changes.get(entry.id) ?? [...entry.models];
    changes.set(entry.id, models);
    if (models.some((model) => model.upstreamModel === selection.upstreamModel && hasPurpose(model, purpose))) continue;
    const existing = models.findIndex((model) => model.upstreamModel === selection.upstreamModel);
    const nextPriority = Math.min(++priority, 1000);
    if (existing >= 0) {
      models[existing] = addPurpose(models[existing], purpose, nextPriority);
      continue;
    }
    if (models.length >= 200) {
      selectionError.value = entry.name + ' 最多可配置 200 个模型。';
      return;
    }
    const base = selection.upstreamModel.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 115);
    let id = base;
    for (let suffix = 2; models.some((model) => model.id === id); suffix++) id = base + '-' + suffix;
    models.push(addPurpose({ id, name: selection.name, upstreamModel: selection.upstreamModel,
      enabled: true, defaultOutputReserve: 100_000,
      ...(purpose.key !== 'chatEnabled' && { chatEnabled: false }) }, purpose, nextPriority));
  }
  for (const entry of providers.value) {
    const models = changes.get(entry.id);
    if (models) entry.models = models;
  }
  selectionError.value = '';
  testResult.value = undefined;
  if (!keepOpen) picker.value = undefined;
}

function stageModel(id: string, model: Model) {
  const entry = providers.value.find((item) => item.id === id);
  const index = entry?.models.findIndex((item) => item.id === model.id) ?? -1;
  if (entry && index >= 0) entry.models.splice(index, 1, model);
  modelEditor.value = undefined;
  testResult.value = undefined;
}

function removeFromGroup({ provider, model }: ModelRow, purpose: Purpose) {
  const updated = removePurpose(model, purpose);
  provider.models = provider.models.flatMap((item) => item.id !== model.id ? [item] :
    purposes.some((group) => hasPurpose(updated, group)) ? [updated] : []);
  testResult.value = undefined;
}

function removeProvider(id: string) {
  providers.value = providers.value.filter((entry) => entry.id !== id);
  pendingKeys.value.delete(id);
  directories.delete(id);
  providerEditor.value = undefined;
  operation.value = undefined;
  testResult.value = undefined;
}

async function perform(work: () => Promise<void>, success = '') {
  if (locked.value) return;
  busy.value = true;
  error.value = '';
  operationError.value = '';
  notice.value = '';
  try {
    await work();
    notice.value = success;
  } catch (failure) {
    if (failure instanceof ApiError && failure.code === 'REVISION_CONFLICT') {
      stale.value = true;
      operation.value = undefined;
      if (dirty.value) {
        error.value = '服务器上的草稿已更新。本页的修改仍保留，刷新配置会载入服务器草稿。';
        return;
      }
      try {
        await load();
        versions.reset();
        error.value = '模型配置已更新，已载入最新版本。请核对后重试。';
      } catch {
        error.value = '模型配置已更新。请刷新后再试。';
      }
    } else if (operation.value) operationError.value = errorMessage(failure);
    else error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}

function saveDraft() {
  const current = data.value;
  if (!current || !editable.value || !dirty.value) return;
  const invalid = providers.value.find((entry) => {
    if (!entry.name.trim()) return true;
    return !providerOrigin(entry.baseUrl);
  });
  if (invalid) {
    error.value = '请检查供应商 ' + invalid.id + ' 的名称和 Base URL。';
    return;
  }
  void perform(async () => {
    const draft = await api<Draft>(root + '/draft', payload('PUT', {
      revision: current.draft.revision,
      providers: providers.value.map(({ hasApiKey: _, models, ...entry }) => ({
        ...entry, models: models.map(({ reasoning: _, ...model }) => model),
      })),
      credentials: Object.fromEntries([...pendingKeys.value].map(([id, entry]) => [id, entry.key])),
    }));
    adopt({ ...current, draft });
  }, '草稿已保存。');
}

function test(modelId: string, vision: boolean) {
  const current = data.value;
  if (!current || !editable.value || dirty.value) return;
  testResult.value = undefined;
  void perform(async () => {
    const result = await api<TestResult>(root + '/draft/tests', payload('POST', { revision: current.draft.revision, modelId, ...(vision ? { vision } : {}) }));
    testResult.value = { modelId, result, vision };
  });
}

function submitOperation() {
  const next = operation.value;
  const current = data.value;
  if (!current || !next || !owner.value || locked.value) return;
  if (next.kind === 'discard') {
    adopt(current);
    operation.value = undefined;
    void nextTick(() => draftStatus.value?.focus({ preventScroll: true }));
    return;
  }
  if (next.kind === 'remove-provider') {
    if (next.id) removeProvider(next.id);
    return;
  }
  if (dirty.value) return;
  if (!reason.value.trim()) return;
  const publishing = next.kind === 'publish';
  const input = {
    expectedActiveVersionId: current.activeVersionId, reason: reason.value.trim(),
    ...(publishing ? { revision: current.draft.revision } : { targetVersionId: next.id }),
  };
  void perform(async () => {
    await api(root + (publishing ? '/publish' : '/rollback'), payload('POST', input));
    operation.value = undefined;
    versions.reset();
    stale.value = true;
    try {
      await load();
      view.value = 'active';
    } catch {
      error.value = '操作已完成，版本读取失败。请刷新查看当前配置。';
    }
  }, publishing ? '模型配置已发布。' : '已回滚并发布新版本。');
}

function shortVersion(id: string) {
  return id.slice(0, 8);
}
</script>

<template>
  <section class="models-page">
    <PageHeading title="模型配置">
      <span v-if="data" class="header-version" :title="data.activeVersionId">当前版本 <strong class="mono">{{ shortVersion(data.activeVersionId) }}</strong></span>
        <button class="icon-button bordered" aria-label="刷新模型配置" title="刷新模型配置" :disabled="busy || loading || (dirty && !stale)" @click="reload"><RefreshCw :size="16" :class="{ spin: loading }" aria-hidden="true" /></button>
    </PageHeading>
    <nav class="tabs" aria-label="模型配置视图">
      <button v-for="(label, key) in tabs" :key="key" :aria-pressed="view === key" @click="view = key">{{ label }}</button>
    </nav>
    <Feedback v-if="data" :error="error" :notice="notice" />
    <ListState v-if="!data" :loading="loading" :error="error" :empty="false" empty-text="" @retry="reload" />

    <template v-if="data && view !== 'history'">
      <p v-if="view === 'active' && activeVersion" class="published-time muted">发布于 {{ dateLabel(activeVersion.publishedAt) }}</p>
      <nav class="purpose-index" aria-label="跳转到配置区">
        <RouterLink :to="{ path: route.path, query: route.query, hash: '#providers' }">
          供应商<span class="purpose-count">{{ renderedProviders.length }}</span>
        </RouterLink>
        <RouterLink v-for="{ purpose, rows } in groups" :key="purpose.key"
          :to="{ path: route.path, query: route.query, hash: '#heading-' + purpose.key }">
          {{ purpose.label }}<span class="purpose-count">{{ rows.length }}</span>
        </RouterLink>
      </nav>
      <section id="providers" class="model-panel provider-panel">
        <header class="section-heading"><h2>供应商</h2>
          <button v-if="editable" :disabled="locked" @click="providerEditor = {}"><Plus :size="16" />添加供应商</button>
        </header>
        <ul v-if="renderedProviders.length" class="provider-list">
          <li v-for="entry in renderedProviders" :key="entry.id" :aria-label="entry.id">
            <div class="provider-controls">
              <div class="provider-identity">
                <strong>{{ entry.name }}</strong><small v-if="entry.name !== entry.id" class="mono">{{ entry.id }}</small>
              </div>
              <span class="status state-dot" :class="{ published: entry.enabled !== false }">{{ entry.enabled === false ? '已停用' : '已启用' }}</span>
              <span v-if="editable" class="muted" aria-live="polite">
                {{ directoryFor(entry)?.loading ? '正在获取…' : directoryFor(entry)?.models.length ? directoryFor(entry)?.models.length + ' 个目录模型' : '' }}
              </span>
              <div class="provider-actions">
                <button type="button" :disabled="editable && locked" @click="providerEditor = { provider: entry }">
                  <Settings2 :size="15" />连接设置
                </button>
                <button v-if="editable" type="button" :disabled="locked || directoryFor(entry)?.loading"
                  @click="discover(entry)">
                  <RefreshCw :size="15" />{{ directoryFor(entry)?.error ? '重试获取目录' : '刷新目录' }}
                </button>
              </div>
            </div>
            <Feedback v-if="editable" :error="directoryFor(entry)?.error" />
          </li>
        </ul>
        <p v-else class="list-state">暂无供应商</p>
      </section>

      <Feedback v-if="testResult && editable"
        :error="testResult.result.ok ? '' : testResult.modelId + (testResult.vision ? ' 图片验证失败 · ' : ' 连接失败 · ') + (testErrors[testResult.result.errorCode ?? ''] ?? '模型暂时不可用。') + ' · ' + testResult.result.latencyMs + ' 毫秒'"
        :notice="testResult.result.ok ? testResult.modelId + (testResult.vision ? ' 图片验证通过 · ' : ' 连接成功 · ') + testResult.result.latencyMs + ' 毫秒' : ''" />

      <div v-if="data.billingCurrency" class="model-pricing-note">
        <span class="muted">计费价格按 {{ data.billingCurrency }} / 百万 token 显示。</span>
        <RouterLink v-if="owner && data.billingCurrency === 'CNY'" to="/billing">前往计费同步</RouterLink>
      </div>
      <section v-for="{ purpose, rows } in groups" :key="purpose.key" class="model-panel" :aria-labelledby="'heading-' + purpose.key">
        <header class="section-heading">
          <div class="group-heading">
            <h2 :id="'heading-' + purpose.key">{{ purpose.label }}</h2>
            <span v-if="!purpose.connected" class="muted">运行时未接入</span>
          </div>
          <button v-if="editable" :disabled="locked || !providers.length" @click="openPicker(purpose)"><Plus :size="16" />添加模型</button>
        </header>
        <div v-if="rows.length" class="table-scroll model-table" :class="{ 'sticky-actions': editable }" tabindex="0" role="region" :aria-label="purpose.label + '列表'">
          <table>
            <thead><tr><th scope="col">模型</th><th scope="col">供应商</th><th scope="col" v-if="purpose.priority">优先级</th>
              <template v-if="data.billingCurrency && purpose.key === 'chatEnabled'">
                <th v-for="key in priceKeys" :key="key" scope="col">{{ priceFields[key] }}</th>
                <th scope="col">计费价格状态</th>
              </template>
              <th scope="col">状态</th><th scope="col" v-if="editable || (data.billingCurrency && purpose.key === 'chatEnabled')">操作</th></tr></thead>
            <tbody>
              <tr v-for="row in rows" :key="row.id">
                <td>
                  <strong class="table-model-id">{{ row.model.name }}
                    <span v-if="purpose.key === 'chatEnabled' && row.model.vision" class="status">视觉</span>
                  </strong>
                  <small class="mono">{{ row.model.upstreamModel }}</small>
                </td>
                <td>{{ row.provider.name }}<small v-if="row.provider.name !== row.provider.id" class="mono">{{ row.provider.id }}</small></td>
                <td v-if="purpose.priority">{{ row.model[purpose.key] }}</td>
                <template v-if="data.billingCurrency && purpose.key === 'chatEnabled'">
                  <td v-for="key in priceKeys" :key="key" class="price-rate">{{ displayRate(row.model.billingPrice, key) }}</td>
                  <td><span class="status state-dot" :class="row.model.billingPrice && !syncStatus(row)?.failure ? 'published' : 'pending'">
                    {{ priceStatus(row) }}
                  </span></td>
                </template>
                <td><span class="status state-dot" :class="{ published: row.model.enabled && row.provider.enabled !== false }">
                  {{ row.provider.enabled === false ? '供应商已停用' : row.model.enabled ? '已启用' : '已停用' }}
                </span></td>
                <td v-if="editable || (data.billingCurrency && purpose.key === 'chatEnabled')">
                  <div class="row-links">
                    <button v-if="data.billingCurrency && purpose.key === 'chatEnabled'" type="button" class="compact" @click="openPrice(row, $event)">查看价格</button>
                    <template v-if="editable">
                    <button class="icon-button" :disabled="locked" :aria-label="'编辑 ' + row.id" title="编辑模型"
                      @click="modelEditor = { row, purpose }"><Pencil :size="15" /></button>
                    <button v-if="purpose.connected" class="compact" :title="purpose.key === 'visionPriority' ? '发送样图并核对识别结果' : '发送文本请求测试聊天接口'"
                      :disabled="locked || dirty || !row.model.enabled || row.provider.enabled === false"
                      @click="test(row.id, purpose.key === 'visionPriority')"><FlaskConical :size="14" />{{ purpose.key === 'visionPriority' ? '验证图片输入' : '测试连接' }}</button>
                    <button v-if="purpose.key === 'chatEnabled' && row.model.vision" class="compact" title="发送样图核对当前模型的视觉识别能力"
                      :disabled="locked || dirty || !row.model.enabled || row.provider.enabled === false"
                      @click="test(row.id, true)"><FlaskConical :size="14" />验证视觉</button>
                    <button class="icon-button danger-text" :disabled="locked"
                      :aria-label="'从' + purpose.label + '移除 ' + row.id" :title="'从' + purpose.label + '移除'"
                      @click="removeFromGroup(row, purpose)"><Trash2 :size="15" /></button>
                    </template>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="group-empty muted">暂无配置</p>
      </section>
      <Teleport v-if="editable" to="#admin-actions">
        <footer class="draft-toolbar">
          <div ref="draftStatus" class="draft-status" tabindex="-1" aria-live="polite">草稿修订 {{ data.draft.revision }}<span v-if="dirty" class="status state-dot pending">未保存</span></div>
          <div class="heading-actions">
            <button v-if="dirty" type="button" class="danger" :disabled="locked" @click="open({ kind: 'discard' })"><RotateCcw :size="15" aria-hidden="true" />放弃更改</button>
            <button type="button" :disabled="locked || !dirty" :class="{ primary: dirty }" @click="saveDraft"><Save :size="15" aria-hidden="true" />保存草稿</button>
            <button type="button" :disabled="locked || dirty" class="primary" @click="open({ kind: 'publish' })"><Send :size="15" aria-hidden="true" />发布配置</button>
          </div>
        </footer>
      </Teleport>
    </template>

    <RecordTable v-if="data && view === 'history'" label="模型发布历史" :loading="historyLoading" :sticky-actions="owner">
        <table class="versions-table">
          <thead><tr><th scope="col">版本</th><th scope="col">发布时间</th><th scope="col">操作者</th><th scope="col">原因</th><th scope="col" v-if="owner">操作</th></tr></thead>
          <tbody><tr v-for="entry in history" :key="entry.versionId">
            <td>
              <span class="mono" :title="entry.versionId">{{ shortVersion(entry.versionId) }}</span>
              <span v-if="entry.versionId === data.activeVersionId" class="badge green version-badge">当前版本</span>
              <small v-if="entry.rollbackOf" :title="entry.rollbackOf">回滚自 {{ shortVersion(entry.rollbackOf) }}</small>
            </td>
            <td class="date-cell">{{ dateLabel(entry.publishedAt) }}</td><td>{{ entry.publishedBy }}</td><td>{{ entry.reason }}</td>
            <td v-if="owner"><button class="outline compact" :disabled="locked || dirty || entry.versionId === data.activeVersionId"
              @click="open({ kind: 'rollback', id: entry.versionId })"><RotateCcw :size="15" />回滚</button></td>
          </tr></tbody>
        </table>
      <template #footer>
        <ListState :loading="historyLoading" :error="historyError" :empty="!history.length" empty-text="暂无发布历史" @retry="refreshHistory" />
        <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="historyLoading" @previous="previous" @next="next" />
      </template>
    </RecordTable>

    <ProviderEditor v-if="providerEditor" :providers="providers" :provider="providerEditor.provider" :editable="editable"
      :has-key="providerEditor.provider && hasKey(providerEditor.provider)"
      :pending-key="providerEditor.provider && pendingKeys.has(providerEditor.provider.id)"
      @close="providerEditor = undefined" @save="stageProvider"
      @remove="open({ kind: 'remove-provider', id: providerEditor.provider?.id })" />
    <ModelPicker v-if="picker && editable" :purpose="picker" :providers="providers" :catalog="catalog" :added="added"
      :loading="discovering" :error="selectionError" @close="picker = undefined" @add="stageSelection" />
    <ModelEditor v-if="modelEditor && editable" :provider="modelEditor.row.provider" :model="modelEditor.row.model" :purpose="modelEditor.purpose"
      @close="modelEditor = undefined" @save="stageModel" />
    <Modal v-if="priceDetails" :title="priceDetails.model.name + ' · 价格详情'" @close="closePrice">
      <dl class="model-price-details">
        <div v-for="key in priceKeys" :key="key"><dt>{{ priceFields[key] }}</dt><dd>{{ displayRate(priceDetails.model.billingPrice, key) }}</dd></div>
        <div><dt>价格单位</dt><dd>{{ data?.billingCurrency }} / 百万 token</dd></div>
        <div><dt>同步状态</dt><dd>{{ priceStatus(priceDetails) }}</dd></div>
        <div><dt>目录模型</dt><dd>{{ syncStatus(priceDetails)?.source ? syncStatus(priceDetails)?.source?.providerId + '/' + syncStatus(priceDetails)?.source?.modelId : '—' }}</dd></div>
        <div v-if="owner && (syncStatus(priceDetails)?.failure === 'CATALOG_MODEL_AMBIGUOUS' || syncStatus(priceDetails)?.selectedSource)">
          <dt>报价选择</dt><dd><RouterLink to="/billing">前往计费选择价格来源</RouterLink></dd>
        </div>
        <div><dt>最近同步</dt><dd>{{ dateLabel(syncStatus(priceDetails)?.syncedAt) }}</dd></div>
      </dl>
      <template #footer><button type="button" @click="closePrice">关闭</button></template>
    </Modal>
    <Modal v-if="operation && owner" :title="operationTitles[operation.kind]" :busy="busy" @close="operation = undefined">
      <Feedback :error="operationError" />
      <form class="stack-form" @submit.prevent="submitOperation">
        <template v-if="operation.kind === 'publish' || operation.kind === 'rollback'">
          <p v-if="operation.kind === 'rollback'" class="muted model-address">目标版本 <span class="mono">{{ operation.id }}</span></p>
          <p v-else class="muted">草稿修订 {{ data?.draft.revision }}</p>
          <label>{{ operation.kind === 'publish' ? '发布原因' : '回滚原因' }}<input v-model="reason" required maxlength="500" :disabled="busy" /></label>
        </template>
        <p v-else-if="operation.kind === 'discard'" class="muted">确定放弃当前未保存的草稿更改并恢复为服务器上的草稿修订 {{ data?.draft.revision }} 吗？</p>
        <p v-else class="muted">从草稿移除 {{ operation.id }}？</p>
        <div class="form-actions">
          <button type="button" :disabled="busy" @click="operation = undefined">取消</button>
          <button :class="operation.kind.startsWith('remove') || operation.kind === 'discard' ? 'danger' : 'primary'" :disabled="busy">
            <Trash2 v-if="operation.kind.startsWith('remove')" :size="15" aria-hidden="true" />
            <RotateCcw v-else-if="operation.kind === 'discard' || operation.kind === 'rollback'" :size="15" aria-hidden="true" />
            <Check v-else :size="15" aria-hidden="true" />
            {{ busy ? '正在提交…' : operationTitles[operation.kind] }}
          </button>
        </div>
      </form>
    </Modal>
  </section>
</template>

<style scoped>
.model-pricing-note { display: flex; gap: .5rem 1rem; flex-wrap: wrap; margin-bottom: .85rem; }
.price-rate { font-variant-numeric: tabular-nums; white-space: nowrap; }
.model-price-details { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .7rem 1rem; margin: 0; }
.model-price-details dt { font-size: .83rem; color: var(--muted, #555f76); }
.model-price-details dd { margin: .2rem 0 0; overflow-wrap: anywhere; }
</style>
