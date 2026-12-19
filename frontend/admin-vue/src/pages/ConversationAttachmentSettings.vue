<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RefreshCw, Save } from 'lucide-vue-next';
import PageHeading from '../components/PageHeading.vue';
import Feedback from '../components/Feedback.vue';
import { errorMessage, payload } from '../api';
import { api } from '../session';

type Settings = { limit: number; revision: number };
const path = '/v1/admin/conversation-attachment-settings';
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
      ? await api<Settings>(path, payload('PUT', { limit: limit.value, revision: saved.value.revision }))
      : await api<Settings>(path);
    saved.value = result;
    limit.value = result.limit;
    if (save) notice.value = '会话附件设置已保存。';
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
    <PageHeading title="会话附件" />
    <Feedback :error="error" :notice="notice" />
    <p v-if="!saved && busy" role="status">正在加载附件设置…</p>
    <button v-if="!saved && !busy" type="button" @click="update()"><RefreshCw :size="15" aria-hidden="true" />重新加载</button>
    <section v-if="saved" class="surface settings-panel" aria-label="会话附件设置">
      <form class="stack-form" @submit.prevent="update(true)">
        <label>每个会话最多保留的上传附件数
          <input v-model.number="limit" type="number" name="limit" min="1" max="2147483647" step="1" required
            :readonly="busy" aria-describedby="attachment-limit-hint" />
        </label>
        <p id="attachment-limit-hint" class="muted">上传的文件和图片一起计数。生成的文件不占额度。调低后，已有附件仍可用于问答，释放名额后可继续上传。</p>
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
