<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { RefreshCw } from 'lucide-vue-next';
import { ApiError, dateLabel, errorMessage, payload } from '../api';
import Feedback from '../components/Feedback.vue';
import Modal from '../components/Modal.vue';
import PageHeading from '../components/PageHeading.vue';
import { api } from '../session';
import DesktopReleasePanel from './DesktopReleasePanel.vue';

type Release = { versionName: string; versionCode: number; apkUrl: string; sha256?: string; notes: string };
type ReleaseState = { revision: number; draft: Release | null; published: Release | null; publishedAt: string | null };

const route = useRoute();
const router = useRouter();
const activeTab = computed<'android' | 'desktop'>(() => (route.query.tab === 'desktop' ? 'desktop' : 'android'));
const desktopPanel = ref<InstanceType<typeof DesktopReleasePanel>>();
function selectTab(tab: 'android' | 'desktop') {
  if (tab === activeTab.value) return;
  void router.replace({ query: tab === 'desktop' ? { ...route.query, tab: 'desktop' } : { ...route.query, tab: undefined } });
}
function refreshCurrent() {
  if (activeTab.value === 'desktop') void desktopPanel.value?.load();
  else void load();
}

const path = '/v1/admin/app-release';
const state = ref<ReleaseState>();
const form = ref<HTMLFormElement>();
const versionName = ref('');
const versionCode = ref<number | ''>('');
const apkUrl = ref('');
const sha256 = ref('');
const notes = ref('');
const confirming = ref(false);
const busy = ref(false);
const error = ref('');
const notice = ref('');
const minimumBuild = computed(() => (state.value?.published?.versionCode ?? 0) + 1);
const maxBuild = 2_100_000_000;

function fill(draft: Release | null) {
  versionName.value = draft?.versionName ?? '';
  versionCode.value = draft?.versionCode ?? '';
  apkUrl.value = draft?.apkUrl ?? '';
  sha256.value = draft?.sha256 ?? '';
  notes.value = draft?.notes ?? '';
}

async function load() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  const firstLoad = !state.value;
  try {
    const result = await api<ReleaseState>(path);
    state.value = result;
    if (firstLoad) fill(result.draft);
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}

function closeConfirm() {
  confirming.value = false;
}

function saveDraft() {
  if (form.value?.reportValidity()) void save(false);
}

async function save(publish: boolean) {
  if (!state.value || busy.value || versionCode.value === '') return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const normalizedSha256 = sha256.value.trim().toLowerCase();
    const result = await api<ReleaseState>(path + (publish ? '/publish' : '/draft'), payload(publish ? 'POST' : 'PUT', {
      revision: state.value.revision,
      versionName: versionName.value,
      versionCode: versionCode.value,
      apkUrl: apkUrl.value,
      ...(normalizedSha256 ? { sha256: normalizedSha256 } : {}),
      notes: notes.value,
    }));
    state.value = result;
    fill(result.draft);
    confirming.value = false;
    notice.value = publish ? `Android ${result.published?.versionName} 已发布。` : '草稿已保存。';
  } catch (failure) {
    error.value = errorMessage(failure);
    if (failure instanceof ApiError && failure.code === 'REVISION_CONFLICT') {
      // Refresh the live version while preserving the administrator's edits.
      try { state.value = await api<ReleaseState>(path); }
      catch { /* The refresh action remains available on the page. */ }
    }
  } finally {
    busy.value = false;
  }
}

function openConfirm() {
  if (busy.value) return;
  error.value = '';
  confirming.value = true;
}

onMounted(load);
</script>

<template>
  <section>
    <PageHeading title="App 发版">
      <button type="button" :disabled="activeTab === 'desktop' ? desktopPanel?.busy : busy" @click="refreshCurrent">
        <RefreshCw :size="15" aria-hidden="true" />刷新状态
      </button>
    </PageHeading>
    <div class="release-tabs" role="tablist" aria-label="客户端平台" @keydown.left.prevent="selectTab('android')" @keydown.right.prevent="selectTab('desktop')">
      <button type="button" role="tab" :tabindex="activeTab === 'android' ? 0 : -1" :aria-selected="activeTab === 'android'" @click="selectTab('android')">Android</button>
      <button type="button" role="tab" :tabindex="activeTab === 'desktop' ? 0 : -1" :aria-selected="activeTab === 'desktop'" @click="selectTab('desktop')">桌面端</button>
    </div>
    <DesktopReleasePanel v-if="activeTab === 'desktop'" ref="desktopPanel" />
    <template v-else>
    <Feedback v-if="!confirming" :error="error" :notice="notice" />
    <p v-if="!state && busy" role="status">正在加载版本信息…</p>
    <div v-if="state" class="release-layout">
      <section class="surface release-panel" aria-labelledby="current-android-release">
        <h2 id="current-android-release">当前发布</h2>
        <template v-if="state.published">
          <p><strong>Android {{ state.published.versionName }}</strong> · 构建号 {{ state.published.versionCode }}</p>
          <p class="muted">发布于 {{ dateLabel(state.publishedAt) }}</p>
          <p v-if="state.published.sha256" class="muted release-hash">SHA-256：<code>{{ state.published.sha256 }}</code></p>
          <p class="release-notes">{{ state.published.notes }}</p>
          <a href="/download">下载当前 APK</a>
        </template>
        <p v-else class="muted">Android 版尚未发布。</p>
      </section>
      <section class="surface release-panel" aria-labelledby="next-android-release">
        <h2 id="next-android-release">{{ state.draft ? '编辑 Android 版本草稿' : '新建 Android 版本' }}</h2>
        <form ref="form" class="stack-form" @submit.prevent="openConfirm">
          <div class="release-fields">
            <label>版本号
              <input v-model.trim="versionName" name="versionName" placeholder="1.4.0" maxlength="64" :disabled="busy" required />
            </label>
            <label>构建号（versionCode）
              <input v-model.number="versionCode" name="versionCode" type="number" :min="minimumBuild" :max="maxBuild"
                step="1" :disabled="busy" required />
            </label>
          </div>
          <label>APK 下载地址
            <input v-model.trim="apkUrl" name="apkUrl" type="url" pattern="https://.+" placeholder="https://"
              maxlength="2048" spellcheck="false" :disabled="busy" required />
          </label>
          <label>APK SHA-256（可选）
            <input v-model.trim="sha256" name="sha256" type="text" pattern="[0-9a-fA-F]{64}"
              placeholder="64 位十六进制校验和，用于 App 内下载校验" maxlength="64" spellcheck="false" :disabled="busy" />
          </label>
          <label>更新说明
            <textarea v-model.trim="notes" name="notes" rows="4" maxlength="4000" :disabled="busy" required />
          </label>
          <div class="form-actions">
            <button type="button" :disabled="busy" @click="saveDraft">保存草稿</button>
            <button type="submit" class="primary" :aria-disabled="busy">发布版本</button>
          </div>
        </form>
      </section>
    </div>
    <Modal v-if="confirming" :title="`发布 Android ${versionName}？`" :busy="busy" @close="closeConfirm">
      <p>发布后，Web 下载和 App 更新将指向这个版本。</p>
      <Feedback :error="error" />
      <template #footer>
        <button type="button" data-initial-focus :disabled="busy" @click="closeConfirm">取消</button>
        <button type="button" class="primary" :disabled="busy || Number(versionCode) < minimumBuild" @click="save(true)">
          {{ busy ? '正在发布…' : '确认发布' }}
        </button>
      </template>
    </Modal>
    </template>
  </section>
</template>

<style scoped>
.release-tabs { display: inline-flex; gap: 4px; padding: 3px; margin-block-end: 16px; border-radius: 9px; background: var(--surface-hover); }
.release-tabs button { border: 0; border-radius: 6px; padding: 6px 14px; background: transparent; color: var(--secondary); font-weight: 500; }
.release-tabs button[aria-selected="true"] { background: var(--paper); color: var(--ink); font-weight: 600; box-shadow: var(--shadow-sm); }
.release-layout { display: grid; gap: 16px; max-inline-size: 44rem; }
.release-panel { display: grid; gap: 12px; padding: clamp(12px, 3vw, 20px); }
.release-panel :is(h2, p) { margin: 0; overflow-wrap: anywhere; }
.release-panel a { justify-self: start; }
.release-notes { white-space: pre-wrap; }
.release-hash code { font-size: 0.85em; overflow-wrap: anywhere; }
.release-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.form-actions { justify-content: end; flex-wrap: wrap; }
@media (max-width: 550px) {
  .release-fields { grid-template-columns: 1fr; }
}
</style>
