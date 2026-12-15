<script setup lang="ts">
import { computed, ref } from 'vue';
import { errorMessage, payload } from '../../api';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';
import Modal from '../../components/Modal.vue';
import { displayRate, priceFields, priceKeys, type CatalogPriceSource, type SyncedPrice } from '../models/contracts';

const props = defineProps<{ row: SyncedPrice }>();
const emit = defineEmits<{ close: []; saved: [source?: CatalogPriceSource] }>();
const sourceKey = (source: CatalogPriceSource) => JSON.stringify([source.providerId, source.modelId]);
const selectedKey = ref(props.row.selectedSource ? sourceKey(props.row.selectedSource) : '');
const filter = ref('');
const saving = ref(false);
const error = ref('');
const options = computed(() => props.row.options ?? []);
const visibleOptions = computed(() => {
  const needle = filter.value.trim().toLowerCase();
  return options.value.filter((entry) => (entry.providerId + '/' + entry.modelId).toLowerCase().includes(needle));
});
const selection = computed(() => options.value.find((entry) => sourceKey(entry) === selectedKey.value));

async function save() {
  if (saving.value || !selection.value) return;
  const { providerId, modelId } = selection.value;
  await submit(providerId, modelId);
}

async function submit(providerId: string, modelId: string) {
  if (saving.value) return;
  error.value = '';
  saving.value = true;
  try {
    await api('/v1/admin/billing/price-sync/source', payload('PUT', { choiceId: props.row.choiceId, providerId, modelId }));
    emit('saved', providerId ? { providerId, modelId } : undefined);
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <Modal title="选择 models.dev 价格来源" :busy="saving" @close="emit('close')">
    <div class="source-picker">
      <p>{{ row.name }} <span class="mono muted">{{ row.modelId }}</span></p>
      <p class="muted">所选目录条目会用于下一次同步。下列价格单位为 CNY / 百万 token。</p>
      <p v-if="row.selectedSource" class="muted">
        已选来源 <span class="mono">{{ row.selectedSource.providerId }}/{{ row.selectedSource.modelId }}</span>
      </p>
      <label v-if="options.length" class="source-filter">搜索供应商或模型 ID
        <input v-model="filter" type="search" data-initial-focus :disabled="saving" />
      </label>
      <Feedback :error="error" />
      <fieldset v-if="visibleOptions.length" class="source-options" :disabled="saving">
        <legend class="sr-only">目录报价</legend>
        <label v-for="entry in visibleOptions" :key="sourceKey(entry)" class="source-option">
          <input v-model="selectedKey" type="radio" name="catalog-price-source" :value="sourceKey(entry)" />
          <span>
            <strong>{{ entry.providerId }}</strong> <span class="mono muted">{{ entry.modelId }}</span>
            <span class="source-rates">
              <span v-for="key in priceKeys" :key="key">{{ priceFields[key] }} <span class="mono">{{ displayRate(entry.price, key) }}</span></span>
            </span>
          </span>
        </label>
      </fieldset>
      <p v-else class="muted">{{ options.length ? '没有符合搜索条件的报价。' : '目录中暂无可选报价。' }}</p>
    </div>
    <template #footer>
      <div class="source-actions">
        <span v-if="selection" class="muted">已选 {{ selection.providerId }} / {{ selection.modelId }}</span>
        <button v-if="row.selectedSource" type="button" :disabled="saving" @click="submit('', '')">恢复自动匹配</button>
        <button type="button" :disabled="saving" @click="emit('close')">取消</button>
        <button class="primary" type="button" :disabled="saving || !selection" @click="save">确认来源</button>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.source-picker, .source-filter { display: grid; gap: .55rem; }
.source-picker p { margin: 0; overflow-wrap: anywhere; }
.source-options { border: 0; margin: 0; padding: 0; min-inline-size: 0; }
.source-option { display: flex; align-items: flex-start; gap: .6rem; padding: .65rem .15rem; border-bottom: 1px solid var(--border); }
.source-option > span { min-width: 0; overflow-wrap: anywhere; }
.source-option input { flex: none; accent-color: var(--accent); }
.source-rates, .source-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem .75rem; }
.source-rates { font-size: .83rem; margin-top: .25rem; }
.source-actions { justify-content: flex-end; }
.source-actions span { max-width: 100%; overflow-wrap: anywhere; }
</style>
