<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { ChevronsUpDown, FlaskConical, Pencil, Plus, RefreshCw, RotateCcw, Save, Search, Send, Settings2 } from 'lucide-vue-next';
import { ApiError, dateLabel, errorMessage, payload } from '../api';
import { usePage } from '../paging';
import { account, api } from '../session';
import Feedback from '../components/Feedback.vue';
import ListState from '../components/ListState.vue';
import Modal from '../components/Modal.vue';
import Pager from '../components/Pager.vue';
import ModelEditor from './models/ModelEditor.vue';
import ProviderEditor from './models/ProviderEditor.vue';
import { root, type ConfigState, type Draft, type Model, type Provider, type TestResult, type Version } from './models/contracts';

const owner = computed(() => account.value?.role === 'owner');
const tabs = { active: '当前配置', draft: '草稿', history: '发布历史' } as const;
const view = ref<keyof typeof tabs>(owner.value ? 'draft' : 'active');
const data = shallowRef<ConfigState>();
const providers = ref<Provider[]>([]);
const selectedProvider = ref({ active: '', draft: '' });
const search = ref('');
const connectionOpen = ref(false);
const directories = ref(new Map<string, { baseUrl: string; models: string[] }>());
const pendingKeys = ref(new Map<string, { origin: string; key: string }>());
const removed = ref(new Map<string, Model[]>());
const selectionError = ref('');
const busy = ref(false);
const loading = ref(true);
const stale = ref(false);
const error = ref('');
const notice = ref('');
const testResult = shallowRef<{ modelId: string; result: TestResult }>();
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
  removed.value.clear();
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
const providerId = computed({
  get: () => {
    const key = view.value === 'draft' ? selectedProvider.value.draft : selectedProvider.value.active;
    return renderedProviders.value.some((entry) => entry.id === key) ? key : renderedProviders.value[0]?.id ?? '';
  },
  set: (id) => {
    selectedProvider.value[view.value === 'draft' ? 'draft' : 'active'] = id;
  },
});
const provider = computed(() => renderedProviders.value.find((entry) => entry.id === providerId.value));
watch([view, providerId], () => {
  search.value = '';
  selectionError.value = '';
  connectionOpen.value = false;
  testResult.value = undefined;
});
const editable = computed(() => view.value === 'draft' && owner.value);
const dirty = computed(() => !!data.value && (pendingKeys.value.size > 0 ||
  JSON.stringify(providers.value) !== JSON.stringify(data.value.draft.providers)));
const locked = computed(() => busy.value || loading.value || stale.value);
const allModels = computed(() => renderedProviders.value.flatMap((entry) => entry.models.map((model) =>
  ({ provider: entry, model, id: entry.id + '/' + model.id }))));

const auxiliaryGroups = computed(() => [
  { label: 'OCR 模型', rows: auxiliaryRows('ocrPriority') },
  { label: '意图识别模型', rows: auxiliaryRows('intentPriority') },
]);
function auxiliaryRows(key: 'ocrPriority' | 'intentPriority') {
  return allModels.value.flatMap((row) => {
    const priority = row.model[key];
    return priority ? [{ ...row, priority }] : [];
  }).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

function originOf(baseUrl: string) {
  try {
    const url = new URL(baseUrl);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      !url.href.includes('?') && !url.href.includes('#') ? url.origin : '';
  } catch {
    return '';
  }
}

function hasKey(entry: Provider) {
  if (!editable.value) return entry.hasApiKey;
  const origin = originOf(entry.baseUrl);
  return !!origin && [data.value?.draft.providers, data.value?.activeConfig.providers].some((entries) =>
    entries?.some((item) => item.id === entry.id && item.hasApiKey && originOf(item.baseUrl) === origin));
}

function changeBase(entry: Provider, value: string) {
  entry.baseUrl = value;
  if (pendingKeys.value.get(entry.id)?.origin !== originOf(value)) pendingKeys.value.delete(entry.id);
}

function changeKey(entry: Provider, key: string) {
  if (key) pendingKeys.value.set(entry.id, { origin: originOf(entry.baseUrl), key });
  else pendingKeys.value.delete(entry.id);
}

const selectedCount = computed(() => provider.value?.models.length ?? 0);
const directoryLoaded = computed(() => provider.value && directories.value.get(provider.value.id)?.baseUrl === provider.value.baseUrl);
const directoryRows = computed(() => {
  const current = provider.value;
  if (!current) return [];
  const published = data.value?.activeConfig.providers.find((item) => item.id === current.id)?.models ?? [];
  const saved = data.value?.draft.providers.find((item) => item.id === current.id)?.models ?? [];
  const found = directories.value.get(current.id);
  type Row = { id: string; selected: Model[]; published: Model[]; previous: Model[] };
  const rows = new Map<string, Row>();
  function row(id: string) {
    let entry = rows.get(id);
    if (!entry) {
      entry = { id, selected: [], published: [], previous: [] };
      rows.set(id, entry);
    }
    return entry;
  }
  if (found?.baseUrl === current.baseUrl) for (const id of found.models) row(id);
  for (const model of current.models) row(model.upstreamModel).selected.push(model);
  for (const model of published) row(model.upstreamModel).published.push(model);
  for (const model of [...saved, ...(removed.value.get(current.id) ?? [])]) row(model.upstreamModel).previous.push(model);
  return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
});
const visibleRows = computed(() => {
  const term = search.value.trim().toLowerCase();
  return directoryRows.value.filter((row) => row.id.toLowerCase().includes(term) ||
    [...row.selected, ...row.published].some((model) => model.id.toLowerCase().includes(term)));
});
const allVisibleSelected = computed(() => !!visibleRows.value.length && visibleRows.value.every((row) => row.selected.length));
const someVisibleSelected = computed(() => !allVisibleSelected.value && visibleRows.value.some((row) => row.selected.length));

function rowStatus(row: (typeof directoryRows.value)[number]) {
  if (!row.selected.length) return row.published.length ? '待移除' : '未选择';
  if (!row.published.length) return '草稿新增';
  const unchanged = row.selected.length === row.published.length &&
    row.selected.every((model) => row.published.some((entry) => entry.id === model.id &&
      entry.name === model.name && entry.enabled === model.enabled));
  return unchanged ? '已发布' : '草稿变更';
}

function setSelection(rows: typeof visibleRows.value, selected: boolean) {
  const entry = provider.value;
  if (!entry || locked.value) return;
  selectionError.value = '';
  if (!selected) {
    const ids = new Set(rows.map(({ id }) => id));
    const discarded = entry.models.filter((model) => ids.has(model.upstreamModel));
    removed.value.set(entry.id, [...(removed.value.get(entry.id) ?? []), ...discarded]);
    entry.models = entry.models.filter((model) => !ids.has(model.upstreamModel));
    return;
  }
  const used = new Set(directoryRows.value.flatMap((row) =>
    [...row.selected, ...row.previous, ...row.published].map((model) => model.id)));
  const additions: Model[] = [];
  for (const row of rows) {
    if (row.selected.length) continue;
    const existing = row.previous.length ? row.previous : row.published;
    if (existing.length) {
      const occupied = new Set([...entry.models, ...additions].map((model) => model.id));
      const restored = [...new Map(existing.map((model) => [model.id, model])).values()]
        .filter((model) => !occupied.has(model.id));
      if (restored.length) {
        additions.push(...restored);
        continue;
      }
    }
    const base = row.id.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 115) || 'model';
    let id = base;
    for (let suffix = 2; used.has(id); suffix++) id = base + '-' + suffix;
    used.add(id);
    additions.push({ id, upstreamModel: row.id, name: row.id, enabled: true });
  }
  if (entry.models.length + additions.length > 200) {
    selectionError.value = '每个供应商最多保存 200 个模型，请缩小筛选范围。';
    return;
  }
  entry.models.push(...additions);
}

function discover(entry: Provider) {
  const current = data.value;
  if (!current || !editable.value) return;
  if (!originOf(entry.baseUrl)) {
    connectionOpen.value = true;
    error.value = '请输入有效的供应商 Base URL。';
    return;
  }
  const key = pendingKeys.value.get(entry.id)?.key;
  if (!key && !hasKey(entry)) {
    connectionOpen.value = true;
    error.value = '请输入 API Key 后获取模型，或手动添加模型。';
    return;
  }
  const baseUrl = entry.baseUrl;
  void perform(async () => {
    const { models } = await api<{ models: string[] }>(root + '/draft/discover', {
      ...payload('POST', { revision: current.draft.revision, providerId: entry.id, baseUrl, ...(key && { apiKey: key }) }),
      signal: controller.signal,
    });
    directories.value.set(entry.id, { baseUrl, models });
  });
}

type Operation = { kind: 'publish' | 'rollback' | 'remove-provider'; id?: string };
const operation = shallowRef<Operation>();
const operationError = ref('');
const reason = ref('');
const modelEditor = shallowRef<{ providerId: string; model?: Model }>();
const addingProvider = ref(false);
const operationTitles = {
  publish: '发布配置', rollback: '回滚版本', 'remove-provider': '移除供应商',
};
function open(next: Operation) {
  if (locked.value) return;
  operationError.value = '';
  reason.value = '';
  operation.value = next;
}
function stageProvider(entry: Provider, key: string) {
  providers.value.push(entry);
  providerId.value = entry.id;
  addingProvider.value = false;
  if (key) {
    changeKey(entry, key);
    discover(entry);
  }
}
function stageModel(id: string, model: Model) {
  const entry = providers.value.find((item) => item.id === id);
  if (!entry) return;
  const index = entry.models.findIndex((item) => item.id === model.id);
  if (index === -1) entry.models.push(model);
  else entry.models.splice(index, 1, model);
  modelEditor.value = undefined;
}
function remove(next: Operation) {
  providers.value = providers.value.filter((entry) => entry.id !== next.id);
  if (next.id) {
    pendingKeys.value.delete(next.id);
    directories.value.delete(next.id);
    removed.value.delete(next.id);
  }
  operation.value = undefined;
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
    return !originOf(entry.baseUrl);
  });
  if (invalid) {
    error.value = '请检查供应商 ' + invalid.id + ' 的名称和 Base URL。';
    providerId.value = invalid.id;
    return;
  }
  void perform(async () => {
    const draft = await api<Draft>(root + '/draft', payload('PUT', {
      revision: current.draft.revision,
      providers: providers.value.map(({ hasApiKey: _, ...entry }) => entry),
      credentials: Object.fromEntries([...pendingKeys.value].map(([id, entry]) => [id, entry.key])),
    }));
    adopt({ ...current, draft });
  }, '草稿已保存。');
}

function test(modelId: string) {
  const current = data.value;
  if (!current || !editable.value || dirty.value) return;
  testResult.value = undefined;
  void perform(async () => {
    const result = await api<TestResult>(root + '/draft/tests', payload('POST', { revision: current.draft.revision, modelId }));
    testResult.value = { modelId, result };
  });
}

function submitOperation() {
  const next = operation.value;
  const current = data.value;
  if (!current || !next || !owner.value || locked.value) return;
  if (next.kind === 'remove-provider') {
    remove(next);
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
    <header class="page-heading"><h1>模型配置</h1>
      <div class="heading-actions">
        <span v-if="data" class="header-version" :title="data.activeVersionId">当前版本 <strong class="mono">{{ shortVersion(data.activeVersionId) }}</strong></span>
        <button class="icon-button bordered" aria-label="刷新模型配置" title="刷新模型配置" :disabled="busy || loading || (dirty && !stale)" @click="reload"><RefreshCw :size="16" /></button>
      </div>
    </header>
    <nav class="tabs" aria-label="模型配置视图">
      <button v-for="(label, key) in tabs" :key="key" :aria-pressed="view === key" @click="view = key">{{ label }}</button>
    </nav>
    <Feedback v-if="data" :error="error" :notice="notice" />
    <ListState v-if="!data" :loading="loading" :error="error" :empty="false" empty-text="" @retry="reload" />

    <template v-if="data && view !== 'history'">
      <p v-if="view === 'active' && activeVersion" class="published-time muted">发布于 {{ dateLabel(activeVersion.publishedAt) }}</p>
      <section class="model-panel provider-panel">
        <header class="section-heading"><h2>供应商</h2>
          <button v-if="editable" :disabled="locked" @click="addingProvider = true"><Plus :size="16" />添加供应商</button>
        </header>
        <template v-if="provider">
          <div class="provider-controls">
            <div class="provider-switch">
              <label class="visually-hidden" for="provider-selection">切换供应商</label>
              <select id="provider-selection" v-model="providerId" :disabled="busy">
                <option v-for="entry in renderedProviders" :key="entry.id" :value="entry.id">{{ entry.name === entry.id || !entry.name ? entry.id : entry.name + ' · ' + entry.id }}</option>
              </select>
              <ChevronsUpDown :size="15" aria-hidden="true" />
            </div>
            <span class="status provider-state" :class="{ published: provider.enabled !== false }">{{ provider.enabled === false ? '已停用' : '已启用' }}</span>
            <div class="provider-actions">
              <button type="button" aria-controls="provider-connection" :aria-expanded="connectionOpen" @click="connectionOpen = !connectionOpen">
                <Settings2 :size="15" />连接设置
              </button>
              <button v-if="editable" :disabled="locked" @click="discover(provider)">
                <RefreshCw :size="15" />{{ directoryLoaded ? '刷新目录' : '获取模型' }}
              </button>
            </div>
          </div>
          <div v-show="connectionOpen" id="provider-connection" class="provider-fields">
          <div v-if="editable" class="provider-row">
            <span>状态</span>
            <div class="control-row">
              <button v-if="editable" class="text-button" :disabled="locked"
                @click="provider.enabled = provider.enabled === false">{{ provider.enabled === false ? '启用供应商' : '停用供应商' }}</button>
              <button v-if="editable" class="text-button danger-text" :disabled="locked" @click="open({ kind: 'remove-provider', id: provider.id })">移除</button>
            </div>
          </div>
          <div v-if="editable" class="provider-row">
            <label for="provider-name">显示名称</label>
            <input id="provider-name" v-model="provider.name" maxlength="200" required :disabled="locked" />
          </div>
          <div class="provider-row">
            <label :for="editable ? 'provider-base-url' : undefined">Base URL</label>
            <input v-if="editable" id="provider-base-url" :value="provider.baseUrl" type="url" maxlength="2048" required :disabled="locked"
              @input="changeBase(provider, ($event.target as HTMLInputElement).value)" />
            <div v-else class="detail-field mono">{{ provider.baseUrl }}</div>
          </div>
          <div class="provider-row">
            <label :for="editable ? 'provider-web-tools' : undefined">联网协议</label>
            <select v-if="editable" id="provider-web-tools" v-model="provider.webTools" :disabled="locked">
              <option :value="undefined">未启用</option>
              <option value="deepseek">DeepSeek Web Tools</option>
            </select>
            <div v-else class="detail-field">{{ provider.webTools ? 'DeepSeek Web Tools' : '未启用' }}</div>
          </div>
          <div class="provider-row">
            <label :for="editable ? 'provider-key' : undefined">API Key</label>
            <div class="control-row">
              <input v-if="editable" id="provider-key" class="provider-key" type="password" autocomplete="new-password" maxlength="8192"
                :value="pendingKeys.get(provider.id)?.key ?? ''" :disabled="locked"
                :placeholder="hasKey(provider) ? '输入新密钥以更新' : '输入 API Key'"
                @input="changeKey(provider, ($event.target as HTMLInputElement).value)" />
              <span v-if="editable && pendingKeys.has(provider.id)" class="status pending">待保存</span>
              <span v-else class="status" :class="{ published: hasKey(provider) }">{{ hasKey(provider) ? '已配置' : '未配置' }}</span>
            </div>
          </div>
          </div>
        </template>
        <p v-else class="list-state">暂无供应商</p>
      </section>

      <section class="model-panel catalog-panel">
        <header class="section-heading"><h2>{{ editable ? '模型目录' : '已发布模型' }}</h2>
          <button v-if="editable" :disabled="locked || !providers.length" @click="modelEditor = { providerId }"><Plus :size="16" />手动添加</button>
        </header>
        <div v-if="editable && provider" class="catalog-tools">
          <label class="search-field"><Search :size="16" /><input v-model="search" type="search" placeholder="搜索模型 ID" aria-label="搜索模型 ID" /></label>
          <span aria-live="polite" class="muted">已选 {{ selectedCount }} 项</span>
        </div>
        <Feedback :error="selectionError" />
        <Feedback v-if="testResult && view === 'draft'"
          :error="testResult.result.ok ? '' : testResult.modelId + ' 连接失败 · ' + (testResult.result.errorCode ?? 'UPSTREAM_ERROR') + ' · ' + testResult.result.latencyMs + ' 毫秒'"
          :notice="testResult.result.ok ? testResult.modelId + ' 连接成功 · ' + testResult.result.latencyMs + ' 毫秒' : ''" />
        <div v-if="editable && provider && visibleRows.length" class="table-scroll model-table" tabindex="0" role="region" aria-label="模型目录">
          <table>
            <thead><tr>
              <th class="select-cell"><input type="checkbox" aria-label="选择筛选结果" :checked="allVisibleSelected"
                :indeterminate.prop="someVisibleSelected" :disabled="locked"
                @change="setSelection(visibleRows, ($event.target as HTMLInputElement).checked)" /></th>
              <th scope="col">模型 ID</th><th scope="col">配置状态</th><th scope="col">操作</th>
            </tr></thead>
            <tbody><tr v-for="row in visibleRows" :key="row.id" :class="{ selected: row.selected.length }">
              <td class="select-cell"><input type="checkbox" :aria-label="'选择 ' + row.id" :checked="!!row.selected.length" :disabled="locked"
                @change="setSelection([row], ($event.target as HTMLInputElement).checked)" /></td>
              <td><strong class="table-model-id mono">{{ row.id }}</strong>
                <small v-for="model in row.selected" :key="model.id" class="mono">{{ provider.id }}/{{ model.id }}{{ model.enabled ? '' : ' · 已停用' }}</small></td>
              <td><span class="status" :class="{ published: rowStatus(row) === '已发布', pending: rowStatus(row) === '待移除' }">{{ rowStatus(row) }}</span></td>
              <td><div v-for="model in row.selected" :key="model.id" class="row-links">
                <button class="icon-button" :disabled="locked" :aria-label="'编辑 ' + model.id" title="编辑模型"
                  @click="modelEditor = { providerId, model }"><Pencil :size="15" /></button>
                <button class="compact" :disabled="locked || dirty || !model.enabled || provider.enabled === false"
                  @click="test(provider.id + '/' + model.id)"><FlaskConical :size="14" />测试连接</button>
              </div></td>
            </tr></tbody>
          </table>
        </div>
        <p v-else-if="editable" class="list-state catalog-empty">{{ search.trim() ? '没有匹配的模型' : '暂无模型' }}</p>
        <div v-else-if="allModels.length" class="table-scroll model-table" tabindex="0" role="region" aria-label="模型列表">
          <table>
            <thead><tr><th>模型标识</th><th>供应商</th><th>状态</th></tr></thead>
            <tbody>
              <tr v-for="row in allModels" :key="row.id">
                <td><strong class="table-model-id">{{ row.id }}</strong><small>{{ row.model.name }} · {{ row.model.upstreamModel }}</small></td>
                <td>{{ row.provider.name }}</td><td><span class="status" :class="{ published: row.model.enabled && row.provider.enabled !== false }">{{ row.model.enabled && row.provider.enabled !== false ? '已启用' : '已停用' }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="list-state">暂无模型</p>
      </section>
      <section v-for="group in auxiliaryGroups" :key="group.label" class="model-panel">
        <header class="section-heading"><h2>{{ group.label }}</h2>
          <button v-if="editable" :disabled="locked || !providers.length" @click="modelEditor = { providerId }"><Plus :size="16" />添加模型</button>
        </header>
        <div v-if="group.rows.length" class="table-scroll model-table">
          <table>
            <thead><tr><th>优先级</th><th>模型</th><th>状态</th><th v-if="editable">操作</th></tr></thead>
            <tbody><tr v-for="row in group.rows" :key="row.id">
              <td>{{ row.priority }}</td><td>{{ row.model.name }} · {{ row.provider.name }}</td>
              <td>{{ row.model.enabled && row.provider.enabled !== false ? '已启用' : '已停用' }}</td>
              <td v-if="editable"><button class="icon-button" :disabled="locked"
                :aria-label="'编辑 ' + row.id" @click="modelEditor = { providerId: row.provider.id, model: row.model }"><Pencil :size="15" /></button></td>
            </tr></tbody>
          </table>
        </div>
        <p v-else class="list-state">暂无配置</p>
      </section>
      <footer v-if="editable" class="draft-toolbar">
        <div class="draft-status" aria-live="polite">草稿修订 {{ data.draft.revision }}<span v-if="dirty" class="status pending">· 未保存</span></div>
        <div class="heading-actions">
          <button v-if="dirty" type="button" :disabled="locked" aria-label="放弃更改" title="放弃更改" @click="adopt(data)"><RotateCcw :size="15" /></button>
          <button type="button" :disabled="locked || !dirty" :class="{ primary: dirty }" @click="saveDraft"><Save :size="15" />保存草稿</button>
          <button type="button" :disabled="locked || dirty" class="primary" @click="open({ kind: 'publish' })"><Send :size="15" />发布配置</button>
        </div>
      </footer>
    </template>

    <div v-if="data && view === 'history'" class="surface" :aria-busy="historyLoading">
      <div class="table-scroll" tabindex="0" role="region" aria-label="模型发布历史">
        <table class="versions-table">
          <thead><tr><th>版本</th><th>发布时间</th><th>操作者</th><th>原因</th><th v-if="owner">操作</th></tr></thead>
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
      </div>
      <ListState :loading="historyLoading" :error="historyError" :empty="!history.length" empty-text="暂无发布历史" @retry="refreshHistory" />
      <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="historyLoading" @previous="previous" @next="next" />
    </div>

    <ProviderEditor v-if="addingProvider && owner" :providers="providers" @close="addingProvider = false" @save="stageProvider" />
    <ModelEditor v-if="modelEditor && owner" :providers="providers" :provider-id="modelEditor.providerId" :model="modelEditor.model"
      @close="modelEditor = undefined" @save="stageModel" />
    <Modal v-if="operation && owner" :title="operationTitles[operation.kind]" :busy="busy" @close="operation = undefined">
      <Feedback :error="operationError" />
      <form class="stack-form" @submit.prevent="submitOperation">
        <template v-if="operation.kind === 'publish' || operation.kind === 'rollback'">
          <p v-if="operation.kind === 'rollback'" class="muted model-address">目标版本 <span class="mono">{{ operation.id }}</span></p>
          <p v-else class="muted">草稿修订 {{ data?.draft.revision }}</p>
          <label>{{ operation.kind === 'publish' ? '发布原因' : '回滚原因' }}<input v-model="reason" required maxlength="500" :disabled="busy" /></label>
        </template>
        <p v-else class="muted">从草稿移除 {{ operation.id }}？</p>
        <div class="form-actions">
          <button type="button" :disabled="busy" @click="operation = undefined">取消</button>
          <button :class="operation.kind.startsWith('remove') ? 'danger' : 'primary'" :disabled="busy">
            {{ busy ? '正在提交…' : operationTitles[operation.kind] }}
          </button>
        </div>
      </form>
    </Modal>
  </section>
</template>
