<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { CheckCircle2, Ellipsis, FlaskConical, KeyRound, Plus, RefreshCw, RotateCcw, Save, Send } from 'lucide-vue-next';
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
const view = ref<keyof typeof tabs>('active');
const data = shallowRef<ConfigState>();
const providers = ref<Provider[]>([]);
const providerId = ref('');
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
watch(renderedProviders, (entries) => {
  if (!entries.some((entry) => entry.id === providerId.value)) providerId.value = entries[0]?.id ?? '';
});
const provider = computed(() => renderedProviders.value.find((entry) => entry.id === providerId.value));
const editable = computed(() => view.value === 'draft' && owner.value);
const dirty = computed(() => !!data.value && JSON.stringify(providers.value) !== JSON.stringify(data.value.draft.providers));
const locked = computed(() => busy.value || loading.value || stale.value);
const allModels = computed(() => renderedProviders.value.flatMap((entry) => entry.models.map((model) => {
  const publishedProvider = data.value?.activeConfig.providers.find((item) => item.id === entry.id);
  const publishedModel = publishedProvider?.models.find((item) => item.id === model.id);
  const matches = !!publishedProvider && !!publishedModel && publishedProvider.baseUrl === entry.baseUrl &&
    publishedProvider.name === entry.name && publishedProvider.includeUsage === entry.includeUsage &&
    publishedProvider.hasApiKey === entry.hasApiKey &&
    publishedModel.name === model.name && publishedModel.upstreamModel === model.upstreamModel &&
    publishedModel.enabled === model.enabled;
  return { provider: entry, model, id: entry.id + '/' + model.id, matches };
})));

function hasKey(entry: Provider) {
  const stored = data.value?.draft.providers.find((item) => item.id === entry.id);
  if (!editable.value || !stored) return entry.hasApiKey;
  try {
    return entry.hasApiKey && new URL(entry.baseUrl).origin === new URL(stored.baseUrl).origin;
  } catch {
    return false;
  }
}

type Operation = { kind: 'key' | 'publish' | 'rollback' | 'remove-provider' | 'remove-model'; id?: string; modelId?: string };
const operation = shallowRef<Operation>();
const operationError = ref('');
const reason = ref('');
const modelEditor = shallowRef<{ providerId: string; model?: Model }>();
const addingProvider = ref(false);
const operationTitles = {
  key: '更新密钥', publish: '发布配置', rollback: '回滚版本', 'remove-provider': '移除供应商', 'remove-model': '移除模型',
};
function open(next: Operation) {
  if (locked.value) return;
  operationError.value = '';
  reason.value = '';
  operation.value = next;
}
function stageProvider(entry: Provider) {
  providers.value.push(entry);
  providerId.value = entry.id;
  addingProvider.value = false;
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
  if (next.kind === 'remove-provider') providers.value = providers.value.filter((entry) => entry.id !== next.id);
  else {
    const entry = providers.value.find((item) => item.id === next.id);
    if (entry) entry.models = entry.models.filter((model) => model.id !== next.modelId);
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
    try {
      const url = new URL(entry.baseUrl);
      return !['http:', 'https:'].includes(url.protocol) || !!url.username || !!url.password ||
        url.href.includes('?') || url.href.includes('#');
    } catch {
      return true;
    }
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

function submitOperation(event: Event) {
  const next = operation.value;
  const current = data.value;
  if (!current || !next || !owner.value || locked.value) return;
  if (next.kind === 'remove-provider' || next.kind === 'remove-model') {
    remove(next);
    return;
  }
  if (dirty.value) return;
  if (next.kind === 'key') {
    const field = (event.currentTarget as HTMLFormElement).elements.namedItem('apiKey') as HTMLInputElement;
    const apiKey = field.value;
    field.value = '';
    if (!apiKey) return;
    void perform(async () => {
      const result = await api<{ revision: number; hasApiKey: boolean }>(
        root + '/draft/providers/' + encodeURIComponent(next.id!) + '/credential',
        payload('PUT', { revision: current.draft.revision, apiKey }),
      );
      adopt({ ...current, draft: { revision: result.revision, providers: current.draft.providers.map((entry) =>
        entry.id === next.id ? { ...entry, hasApiKey: result.hasApiKey } : entry) } });
      operation.value = undefined;
    }, 'API Key 已更新。');
    return;
  }
  if (!reason.value.trim()) return;
  const publishing = next.kind === 'publish';
  const input = {
    expectedActiveVersionId: current.activeVersionId, reason: reason.value.trim(),
    ...(publishing ? { revision: current.draft.revision } : { targetVersionId: next.id }),
  };
  void perform(async () => {
    await api(root + (publishing ? '/publish' : '/rollback'), payload('POST', input));
    operation.value = undefined;
    view.value = 'active';
    versions.reset();
    stale.value = true;
    try {
      await load();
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
        <button v-if="owner && data" class="primary" :disabled="locked || dirty" @click="open({ kind: 'publish' })"><Send :size="16" />发布配置</button>
      </div>
    </header>
    <nav class="tabs" aria-label="模型配置视图">
      <button v-for="(label, key) in tabs" :key="key" :aria-pressed="view === key" @click="view = key">{{ label }}</button>
    </nav>
    <Feedback v-if="data" :error="error" :notice="notice" />
    <ListState v-if="!data" :loading="loading" :error="error" :empty="false" empty-text="" @retry="reload" />

    <template v-if="data && view !== 'history'">
      <div class="surface version-bar">
        <div v-if="view === 'draft'"><span class="badge amber">草稿</span><span>修订 {{ data.draft.revision }}</span><span v-if="dirty" class="muted">有未保存的修改</span></div>
        <div><span class="badge green">已发布</span><span v-if="activeVersion">上次发布时间 {{ dateLabel(activeVersion.publishedAt) }}</span></div>
        <div v-if="editable">
          <button v-if="dirty" type="button" :disabled="locked" @click="adopt(data)"><RotateCcw :size="15" />放弃更改</button>
          <button class="primary" type="button" :disabled="locked || !dirty" @click="saveDraft"><Save :size="15" />保存草稿</button>
        </div>
      </div>

      <section class="surface model-panel">
        <header class="section-heading"><h2>供应商配置</h2>
          <button v-if="editable" class="outline" :disabled="locked" @click="addingProvider = true"><Plus :size="16" />添加供应商</button>
        </header>
        <div v-if="provider" class="provider-fields">
          <div class="provider-row">
            <label for="provider-selection">供应商</label>
            <div class="control-row">
              <select id="provider-selection" v-model="providerId">
                <option v-for="entry in renderedProviders" :key="entry.id" :value="entry.id">{{ entry.name || entry.id }}</option>
              </select>
              <span class="muted mono provider-protocol">{{ provider.protocol }}</span>
              <button v-if="editable" class="text-button danger-text" :disabled="locked" @click="open({ kind: 'remove-provider', id: provider.id })">移除</button>
            </div>
          </div>
          <div v-if="editable" class="provider-row">
            <label for="provider-name">显示名称</label>
            <input id="provider-name" v-model="provider.name" maxlength="200" required :disabled="locked" />
          </div>
          <div class="provider-row">
            <label :for="editable ? 'provider-base-url' : undefined">Base URL</label>
            <input v-if="editable" id="provider-base-url" v-model="provider.baseUrl" type="url" maxlength="2048" required :disabled="locked" />
            <div v-else class="detail-field mono">{{ provider.baseUrl }}</div>
          </div>
          <div class="provider-row">
            <span>API Key</span>
            <div class="control-row">
              <div class="key-state" :class="{ configured: hasKey(provider) }">
                <CheckCircle2 v-if="hasKey(provider)" :size="16" /><KeyRound v-else :size="16" />
                {{ hasKey(provider) ? '已配置' : '未配置' }}
              </div>
              <button v-if="editable" class="outline" :disabled="locked || dirty" @click="open({ kind: 'key', id: provider.id })">更新密钥</button>
            </div>
          </div>
        </div>
        <p v-else class="list-state">暂无供应商</p>
      </section>

      <section class="surface model-panel">
        <header class="section-heading"><h2>模型列表</h2>
          <button v-if="editable" class="outline" :disabled="locked || !providers.length" @click="modelEditor = { providerId }"><Plus :size="16" />添加模型</button>
        </header>
        <Feedback v-if="testResult && view === 'draft'"
          :error="testResult.result.ok ? '' : testResult.modelId + ' 连接失败 · ' + (testResult.result.errorCode ?? 'UPSTREAM_ERROR') + ' · ' + testResult.result.latencyMs + ' 毫秒'"
          :notice="testResult.result.ok ? testResult.modelId + ' 连接成功 · ' + testResult.result.latencyMs + ' 毫秒' : ''" />
        <div class="table-scroll model-table" tabindex="0" role="region" aria-label="模型列表">
          <table>
            <thead><tr><th>模型标识</th><th>供应商</th><th>状态</th><th>配置状态</th><th v-if="editable">操作</th></tr></thead>
            <tbody>
              <tr v-for="row in allModels" :key="row.id">
                <td><strong class="table-model-id">{{ row.id }}</strong><small>{{ row.model.name }} · {{ row.model.upstreamModel }}</small></td>
                <td>{{ row.provider.name }}</td><td><span class="badge" :class="row.model.enabled ? 'green' : 'gray'">{{ row.model.enabled ? '已启用' : '已停用' }}</span></td>
                <td>{{ row.matches ? '与已发布参数一致' : '有未发布的修改' }}</td>
                <td v-if="editable">
                  <div class="row-links">
                    <button class="outline compact" :disabled="locked || dirty || !row.model.enabled" @click="test(row.id)"><FlaskConical :size="14" />测试连接</button>
                    <button class="icon-button" :disabled="locked" :aria-label="'编辑 ' + row.id" title="编辑模型" @click="modelEditor = { providerId: row.provider.id, model: row.model }"><Ellipsis :size="18" /></button>
                    <button class="text-button danger-text" :disabled="locked" @click="open({ kind: 'remove-model', id: row.provider.id, modelId: row.model.id })">移除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="!allModels.length" class="list-state">暂无模型</p>
      </section>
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
        <template v-if="operation.kind === 'key'">
          <p class="muted">供应商 {{ operation.id }}</p>
          <label>新 API Key<input type="password" name="apiKey" required maxlength="8192" autocomplete="new-password" :disabled="busy" /></label>
        </template>
        <template v-else-if="operation.kind === 'publish' || operation.kind === 'rollback'">
          <p v-if="operation.kind === 'rollback'" class="muted model-address">目标版本 <span class="mono">{{ operation.id }}</span></p>
          <p v-else class="muted">草稿修订 {{ data?.draft.revision }}</p>
          <label>{{ operation.kind === 'publish' ? '发布原因' : '回滚原因' }}<input v-model="reason" required maxlength="500" :disabled="busy" /></label>
        </template>
        <p v-else class="muted">从草稿移除 {{ operation.modelId ?? operation.id }}？</p>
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
