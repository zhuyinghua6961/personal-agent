<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { AlertTriangle, RefreshCw, Save } from 'lucide-vue-next';
import PageHeading from '../components/PageHeading.vue';
import Feedback from '../components/Feedback.vue';
import { errorMessage, payload } from '../api';
import { api } from '../session';

type Settings = { enabled: boolean; baseUrl: string; revision: number; canEnable: boolean };
const path = '/v1/admin/conversation-share-settings';
const saved = ref<Settings>();
const enabled = ref(false);
const baseUrl = ref('');
const busy = ref(false);
const error = ref('');
const notice = ref('');
const normalizedOrigin = computed(() => {
  try {
    const url = new URL(baseUrl.value);
    if (url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) return url.origin;
  } catch { /* The server validates the submitted URL. */ }
  return baseUrl.value;
});
const invalidates = computed(() => saved.value?.enabled
  && (!enabled.value || normalizedOrigin.value !== saved.value.baseUrl));

function adopt(result: Settings) {
  saved.value = result;
  enabled.value = result.enabled;
  baseUrl.value = result.baseUrl;
}

async function update(save = false) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    if (save && saved.value) {
      adopt(await api<Settings>(path, payload('PUT', { enabled: enabled.value, baseUrl: baseUrl.value, revision: saved.value.revision })));
      notice.value = '会话分享设置已保存。';
    } else {
      adopt(await api<Settings>(path));
    }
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
    <PageHeading title="会话分享" />
    <Feedback :error="error" :notice="notice" />
    <p v-if="!saved && busy" role="status">正在加载分享设置…</p>
    <button v-if="!saved && !busy" type="button" @click="update()"><RefreshCw :size="15" aria-hidden="true" />重新加载</button>
    <section v-if="saved" class="surface settings-panel" aria-label="会话分享设置">
      <form class="stack-form" @submit.prevent="update(true)">
        <label>Base URL
          <input v-model.trim="baseUrl" name="baseUrl" type="url" placeholder="https://share.example.com"
            :required="enabled" :disabled="busy" maxlength="512" spellcheck="false" aria-describedby="share-origin-hint" />
        </label>
        <p id="share-origin-hint" class="muted">填写部署已配置的分享地址。任何持有链接的人都可在有效期内查看所选内容。</p>
        <label class="sharing-toggle">
          <input type="checkbox" v-model="enabled" :disabled="busy || (!saved.canEnable && !enabled)" />
          启用会话分享
        </label>
        <p v-if="!saved.canEnable" class="muted">请先在部署环境配置会话分享密钥。</p>
        <p v-if="invalidates" role="status" class="feedback warning"><AlertTriangle :size="16" aria-hidden="true" /><span>保存后，现有分享链接将永久失效。</span></p>
        <div class="form-actions">
          <button class="primary" :disabled="busy"><Save :size="16" aria-hidden="true" />保存设置</button>
          <button type="button" :disabled="busy" @click="update()"><RefreshCw :size="15" aria-hidden="true" />重新加载</button>
        </div>
      </form>
    </section>
  </section>
</template>

<style scoped>
.settings-panel { max-inline-size: 38rem; }
label.sharing-toggle { display: flex; align-items: center; gap: 0.6rem; }
.sharing-toggle input { inline-size: auto; }
p { margin-block: 0; }
</style>
