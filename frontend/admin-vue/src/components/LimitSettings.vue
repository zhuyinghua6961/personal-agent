<script setup lang="ts">
import { onMounted, ref, useId } from 'vue';
import { RefreshCw, Save } from 'lucide-vue-next';
import PageHeading from './PageHeading.vue';
import Feedback from './Feedback.vue';
import { errorMessage, payload } from '../api';
import { api } from '../session';

type Settings = { limit: number; revision: number };
const props = defineProps<{ path: string; title: string; label: string; hint: string; max?: number; embedded?: boolean }>();
const hintId = useId();
const saved = ref<Settings>();
const limit = ref<number | ''>('');
const busy = ref(false);
const error = ref('');
const notice = ref('');

async function update(save = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = save && saved.value
      ? await api<Settings>(props.path, payload('PUT', { limit: limit.value, revision: saved.value.revision }))
      : await api<Settings>(props.path);
    saved.value = result;
    limit.value = result.limit;
    if (save) notice.value = props.title + '设置已保存。';
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}
onMounted(() => update());
</script>

<template>
  <section>
    <PageHeading v-if="!embedded" :title="title" />
    <h2 v-else>{{ title }}</h2>
    <Feedback :error="error" :notice="notice" />
    <p v-if="!saved && busy" role="status">正在加载{{ title }}设置…</p>
    <button v-if="!saved && !busy" type="button" @click="update()"><RefreshCw :size="15" aria-hidden="true" />重新加载</button>
    <section v-if="saved" class="surface settings-panel" :aria-label="title + '设置'">
      <form class="stack-form" @submit.prevent="update(true)">
        <label>{{ label }}
          <input v-model.number="limit" type="number" name="limit" min="1" :max="max ?? 2147483647" step="1" required
            :readonly="busy" :aria-describedby="hintId" />
        </label>
        <p :id="hintId" class="muted">{{ hint }}</p>
        <div class="form-actions">
          <button class="primary" :aria-disabled="busy"><Save :size="16" aria-hidden="true" />保存设置</button>
          <button type="button" :aria-disabled="busy" @click="update()"><RefreshCw :size="15" aria-hidden="true" />重新加载</button>
        </div>
      </form>
    </section>
  </section>
</template>

<style scoped>
.settings-panel { max-inline-size: 38rem; }
p { margin-block: 0; }
</style>
