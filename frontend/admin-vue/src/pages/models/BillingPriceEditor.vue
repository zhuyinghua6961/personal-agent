<script setup lang="ts">
import { computed, ref } from 'vue';
import { errorMessage, payload } from '../../api';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';
import { priceFields, priceKeys, pricePattern, root, usageFormats, usesPrice, type BillingPrice, type UsageFormat } from './contracts';

const props = defineProps<{ currency: string; price?: BillingPrice; canSync: boolean }>();
const emit = defineEmits<{ change: [price?: BillingPrice]; sync: [] }>();
const mode = ref(props.price ? priceKeys.every((key) => Number(props.price?.[key]) === 0) ? 'free' : 'paid' : 'unset');
const format = ref<UsageFormat>(props.price?.usageFormat ?? 'cache-read');
const values = ref(Object.fromEntries(priceKeys.map((key) => [key, props.price?.[key] ?? ''])) as Record<typeof priceKeys[number], string>);
const normalized = computed<BillingPrice>(() => ({
  currency: props.currency, usageFormat: mode.value === 'free' ? 'uncached' : format.value,
  ...Object.fromEntries(priceKeys.map((key) => [key, mode.value === 'free' || !usesPrice(key, format.value) ? '0' : values.value[key]])),
} as BillingPrice));
const preview = ref('');
const error = ref('');
const busy = ref(false);
const example = computed(() => [8000, format.value !== 'uncached' ? 2000 : 0, format.value === 'cache-read-write' ? 1000 : 0, 1000]);
function change() {
  preview.value = '';
  error.value = '';
  emit('change', mode.value === 'unset' ? undefined : normalized.value);
}
async function quote() {
  const price = normalized.value;
  busy.value = true;
  error.value = '';
  try {
    const result = await api<{ amount: string }>(root + '/draft/price-preview', payload('POST', { price, counts: example.value }));
    if (normalized.value === price && mode.value === 'paid') preview.value = result.amount;
  } catch (failure) {
    if (normalized.value === price && mode.value === 'paid') error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <fieldset class="price-editor stack-form">
    <legend>计费价格</legend>
    <label>计费方式<select v-model="mode" @change="change">
      <option value="unset">未配置</option><option value="free">免费</option><option value="paid">按 token 计费</option>
    </select></label>
    <template v-if="mode === 'paid'">
      <label>供应商用量口径<select v-model="format" @change="change">
        <option v-for="(label, key) in usageFormats" :key="key" :value="key">{{ label }}</option>
      </select></label>
      <p class="muted">价格单位为 {{ currency }} / 百万 token，最多 6 位小数。</p>
      <div class="price-grid">
        <label v-for="key in priceKeys.filter((key) => usesPrice(key, format))" :key="key">{{ priceFields[key] }}
          <input v-model.trim="values[key]" required inputmode="decimal" :pattern="pricePattern" @input="change" />
        </label>
      </div>
      <div>
        <button type="button" :disabled="busy" @click="quote">预览样例费用</button>
        <p v-if="preview" role="status" class="muted">{{ example.map((count, i) => priceFields[priceKeys[i]] + ' ' + count).join('、') }} token，合计 {{ currency }} {{ preview }}</p>
        <Feedback :error="error" />
      </div>
    </template>
    <button type="button" :disabled="!canSync" class="sync-button" @click="emit('sync')">从 models.dev 同步</button>
  </fieldset>
</template>

<style scoped>
.price-editor { min-inline-size: 0; padding: 0.8rem; border: 1px solid var(--line, #d5d9df); }
.price-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 0.6rem; }
.price-editor p { margin: 0.3rem 0; }
.sync-button { justify-self: start; }
</style>
