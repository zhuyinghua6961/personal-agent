<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Check, ChevronLeft, ChevronRight, Plus, Search } from 'lucide-vue-next';
import Feedback from '../../components/Feedback.vue';
import Modal from '../../components/Modal.vue';
import ManualModel from './ManualModel.vue';
import { modelKey, type CatalogModel, type Provider } from './contracts';
import type { Purpose } from './purposes';

const props = defineProps<{
  purpose: Purpose; providers: Provider[]; catalog: CatalogModel[]; added: Set<string>; loading: boolean; error: string;
}>();
const emit = defineEmits<{ close: []; add: [CatalogModel[], keepOpen?: boolean] }>();
const search = ref('');
const providerId = ref('');
const page = ref(0);
const pageSize = 100;
const selected = ref(new Set<string>());
const manual = ref(false);
function toggle(key: string, checked: boolean) {
  if (checked) selected.value.add(key);
  else selected.value.delete(key);
}
const providerLabels = computed(() => new Map(props.providers.map((provider) =>
  [provider.id, provider.name === provider.id ? provider.id : provider.name + ' · ' + provider.id])));
const filtered = computed(() => {
  const term = search.value.trim().toLowerCase();
  return props.catalog.filter((model) => (!providerId.value || model.providerId === providerId.value) &&
    (model.name.toLowerCase().includes(term) || model.upstreamModel.toLowerCase().includes(term)));
});
const pageCount = computed(() => Math.ceil(filtered.value.length / pageSize));
const rows = computed(() => filtered.value.slice(page.value * pageSize, (page.value + 1) * pageSize));
const chosen = computed(() => props.catalog.filter((model) => {
  const key = modelKey(model);
  return selected.value.has(key) && !props.added.has(key);
}));
watch([search, providerId], () => { page.value = 0; });
watch(pageCount, (count) => { page.value = Math.min(page.value, Math.max(0, count - 1)); });
</script>

<template>
  <Modal :title="'添加模型 · ' + purpose.label" class="model-picker" @close="emit('close')">
    <Feedback :error="error" />
    <div class="catalog-tools">
      <label class="search-field"><Search :size="16" aria-hidden="true" />
        <input v-model="search" type="search" placeholder="搜索模型名称或 ID" aria-label="搜索模型名称或 ID" data-initial-focus />
      </label>
      <select v-model="providerId" aria-label="按供应商过滤">
        <option value="">全部供应商</option>
        <option v-for="[id, label] in providerLabels" :key="id" :value="id">{{ label }}</option>
      </select>
    </div>
    <fieldset v-if="rows.length" class="catalog-options">
      <legend class="visually-hidden">模型目录</legend>
      <label v-for="model in rows" :key="modelKey(model)" class="catalog-option">
        <input type="checkbox" :disabled="added.has(modelKey(model))"
          :checked="added.has(modelKey(model)) || selected.has(modelKey(model))"
          @change="toggle(modelKey(model), ($event.target as HTMLInputElement).checked)"
          :aria-label="'选择 ' + model.upstreamModel + ' · ' + model.providerId" />
        <span>
          <strong>{{ model.name }}</strong>
          <small>{{ providerLabels.get(model.providerId) }}<template v-if="model.name !== model.upstreamModel"> · {{ model.upstreamModel }}</template></small>
        </span>
        <span v-if="added.has(modelKey(model))" class="status published">已添加</span>
      </label>
    </fieldset>
    <p v-else class="list-state" aria-live="polite">
      {{ loading ? '正在获取模型目录…' : catalog.length ? '没有匹配的模型' : '暂无目录模型，可刷新供应商目录或手动添加。' }}
    </p>
    <div v-if="pageCount > 1" class="catalog-pagination">
      <button type="button" class="compact" :disabled="page === 0" @click="page--"><ChevronLeft :size="15" aria-hidden="true" />上一页</button>
      <span class="muted mono">{{ page + 1 }} / {{ pageCount }}</span>
      <button type="button" class="compact" :disabled="page + 1 >= pageCount" @click="page++">下一页<ChevronRight :size="15" aria-hidden="true" /></button>
    </div>
    <template #footer>
      <div class="picker-actions">
        <button type="button" class="text-button" @click="manual = true"><Plus :size="15" aria-hidden="true" />手动添加</button>
        <div class="form-actions">
          <span aria-live="polite" class="muted">已选 {{ chosen.length }} 项</span>
          <button type="button" @click="emit('close')">取消</button>
          <button type="button" class="primary" :disabled="!chosen.length" @click="emit('add', chosen)"><Check :size="15" aria-hidden="true" />添加所选</button>
        </div>
      </div>
    </template>
  </Modal>
  <ManualModel v-if="manual" :providers="providers" :purpose="purpose" @close="manual = false"
    @add="emit('add', [$event], true); manual = false" />
</template>
