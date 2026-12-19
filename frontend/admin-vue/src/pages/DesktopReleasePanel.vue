<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ApiError, dateLabel, errorMessage, payload } from '../api';
import Feedback from '../components/Feedback.vue';
import Modal from '../components/Modal.vue';
import { api } from '../session';

type Artifact = { url: string; sha256?: string; fileName?: string };
type DesktopRelease = {
  versionName: string;
  versionCode: number;
  notes: string;
  artifacts: Record<string, Artifact>;
};
type DesktopReleaseState = {
  revision: number;
  draft: DesktopRelease | null;
  published: DesktopRelease | null;
  publishedAt: string | null;
};

const platformOptions = [
  { key: 'darwin-arm64', platform: 'darwin', arch: 'arm64', label: 'macOS (Apple Silicon / arm64)', placeholder: 'https://.../Personal-Agent-0.2.0-arm64.dmg' },
  { key: 'darwin-x64', platform: 'darwin', arch: 'x64', label: 'macOS (Intel / x64)', placeholder: 'https://.../Personal-Agent-0.2.0-x64.dmg' },
  { key: 'win32-x64', platform: 'win32', arch: 'x64', label: 'Windows (x64)', placeholder: 'https://.../Personal-Agent-Setup-0.2.0.exe' },
  { key: 'win32-arm64', platform: 'win32', arch: 'arm64', label: 'Windows (arm64)', placeholder: 'https://.../Personal-Agent-Setup-0.2.0-arm64.exe' },
  { key: 'linux-x64', platform: 'linux', arch: 'x64', label: 'Linux (x64)', placeholder: 'https://.../Personal-Agent-0.2.0.AppImage' },
] as const;

const path = '/v1/admin/desktop-release';
const maxBuild = 2_100_000_000;
const state = ref<DesktopReleaseState>();
const form = ref<HTMLFormElement>();
const versionName = ref('');
const versionCode = ref<number | ''>('');
const notes = ref('');
const artifactDrafts = ref<Record<string, { url: string; sha256: string; fileName: string }>>(
  Object.fromEntries(platformOptions.map((item) => [item.key, { url: '', sha256: '', fileName: '' }])),
);
const confirming = ref(false);
const busy = ref(false);
const error = ref('');
const notice = ref('');
const minimumBuild = computed(() => (state.value?.published?.versionCode ?? 0) + 1);

function fill(draft: DesktopRelease | null) {
  versionName.value = draft?.versionName ?? '';
  versionCode.value = draft?.versionCode ?? '';
  notes.value = draft?.notes ?? '';
  for (const item of platformOptions) {
    const existing = draft?.artifacts?.[item.key];
    artifactDrafts.value[item.key] = {
      url: existing?.url ?? '',
      sha256: existing?.sha256 ?? '',
      fileName: existing?.fileName ?? '',
    };
  }
}

function buildArtifactsPayload(): Record<string, Artifact> {
  const artifacts: Record<string, Artifact> = {};
  for (const item of platformOptions) {
    const entry = artifactDrafts.value[item.key];
    const url = entry.url.trim();
    if (!url) continue;
    const sha256 = entry.sha256.trim().toLowerCase();
    const fileName = entry.fileName.trim();
    artifacts[item.key] = {
      url,
      ...(sha256 ? { sha256 } : {}),
      ...(fileName ? { fileName } : {}),
    };
  }
  return artifacts;
}

function downloadHref(key: string) {
  const option = platformOptions.find((item) => item.key === key);
  return option ? `/download/desktop?platform=${option.platform}&arch=${option.arch}` : '/download/desktop';
}

function platformLabel(key: string) {
  return platformOptions.find((item) => item.key === key)?.label ?? key;
}

async function load() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  const firstLoad = !state.value;
  try {
    const result = await api<DesktopReleaseState>(path);
    state.value = result;
    if (firstLoad) fill(result.draft);
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}

function validateBeforeAction(): boolean {
  if (!form.value?.reportValidity()) return false;
  if (Object.keys(buildArtifactsPayload()).length === 0) {
    error.value = '请至少填写一个平台的 HTTPS 安装包下载地址。';
    return false;
  }
  error.value = '';
  return true;
}

function saveDraft() {
  if (validateBeforeAction()) void save(false);
}

function openConfirm() {
  if (busy.value || !validateBeforeAction()) return;
  confirming.value = true;
}

function closeConfirm() {
  confirming.value = false;
}

async function save(publish: boolean) {
  if (!state.value || busy.value || versionCode.value === '') return;
  const artifacts = buildArtifactsPayload();
  if (Object.keys(artifacts).length === 0) {
    error.value = '请至少填写一个平台的 HTTPS 安装包下载地址。';
    return;
  }
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await api<DesktopReleaseState>(path + (publish ? '/publish' : '/draft'), payload(publish ? 'POST' : 'PUT', {
      revision: state.value.revision,
      versionName: versionName.value,
      versionCode: versionCode.value,
      notes: notes.value,
      artifacts,
    }));
    state.value = result;
    fill(result.draft);
    confirming.value = false;
    notice.value = publish ? `桌面端 ${result.published?.versionName} 已发布。` : '桌面端草稿已保存。';
  } catch (failure) {
    error.value = errorMessage(failure);
    if (failure instanceof ApiError && failure.code === 'REVISION_CONFLICT') {
      try { state.value = await api<DesktopReleaseState>(path); }
      catch { /* The refresh action remains available. */ }
    }
  } finally {
    busy.value = false;
  }
}

defineExpose({ load, busy });
onMounted(load);
</script>

<template>
  <Feedback v-if="!confirming" :error="error" :notice="notice" />
  <p v-if="!state && busy" role="status">正在加载桌面端版本信息…</p>
  <div v-if="state" class="release-layout">
    <section class="surface release-panel" aria-labelledby="current-desktop-release">
      <h2 id="current-desktop-release">当前发布</h2>
      <template v-if="state.published">
        <p><strong>桌面端 {{ state.published.versionName }}</strong> · 构建号 {{ state.published.versionCode }}</p>
        <p class="muted">发布于 {{ dateLabel(state.publishedAt) }}</p>
        <p class="release-notes">{{ state.published.notes }}</p>
        <ul class="artifact-list">
          <li v-for="(art, key) in state.published.artifacts" :key="key" class="artifact-item">
            <div class="artifact-head">
              <strong>{{ platformLabel(String(key)) }}</strong>
              <a :href="downloadHref(String(key))">下载安装包</a>
            </div>
            <p v-if="art.fileName" class="muted">文件名：<code>{{ art.fileName }}</code></p>
            <p v-if="art.sha256" class="muted release-hash">SHA-256：<code>{{ art.sha256 }}</code></p>
          </li>
        </ul>
      </template>
      <p v-else class="muted">桌面端尚未发布。</p>
    </section>

    <section class="surface release-panel" aria-labelledby="next-desktop-release">
      <h2 id="next-desktop-release">{{ state.draft ? '编辑桌面端版本草稿' : '新建桌面端版本' }}</h2>
      <form ref="form" class="stack-form" @submit.prevent="openConfirm">
        <div class="release-fields">
          <label>版本号
            <input v-model.trim="versionName" name="versionName" placeholder="0.2.0" maxlength="64" :disabled="busy" required />
          </label>
          <label>构建号（versionCode）
            <input v-model.number="versionCode" name="versionCode" type="number" :min="minimumBuild" :max="maxBuild"
              step="1" :disabled="busy" required />
          </label>
        </div>
        <label>更新说明
          <textarea v-model.trim="notes" name="notes" rows="4" maxlength="4000" :disabled="busy" required />
        </label>

        <fieldset class="artifact-fieldset">
          <legend>各平台安装包（至少填写一个）</legend>
          <div v-for="item in platformOptions" :key="item.key" class="artifact-editor">
            <p class="artifact-title">{{ item.label }}</p>
            <label>HTTPS 下载地址
              <input
                v-model.trim="artifactDrafts[item.key].url"
                :name="`artifact-${item.key}-url`"
                type="url"
                pattern="https://.+"
                :placeholder="item.placeholder"
                maxlength="2048"
                spellcheck="false"
                :disabled="busy"
              />
            </label>
            <div class="release-fields">
              <label>SHA-256（可选）
                <input
                  v-model.trim="artifactDrafts[item.key].sha256"
                  :name="`artifact-${item.key}-sha256`"
                  type="text"
                  pattern="[0-9a-fA-F]{64}"
                  placeholder="64 位十六进制校验和"
                  maxlength="64"
                  spellcheck="false"
                  :disabled="busy"
                />
              </label>
              <label>文件名（可选）
                <input
                  v-model.trim="artifactDrafts[item.key].fileName"
                  :name="`artifact-${item.key}-fileName`"
                  type="text"
                  placeholder="留空则从地址推断"
                  maxlength="160"
                  spellcheck="false"
                  :disabled="busy"
                />
              </label>
            </div>
          </div>
        </fieldset>

        <div class="form-actions">
          <button type="button" :disabled="busy" @click="saveDraft">保存草稿</button>
          <button type="submit" class="primary" :aria-disabled="busy">发布版本</button>
        </div>
      </form>
    </section>
  </div>

  <Modal v-if="confirming" :title="`发布桌面端 ${versionName}？`" :busy="busy" @close="closeConfirm">
    <p>发布后，桌面端检查更新（<code>/download/desktop</code>）将指向这个版本。</p>
    <Feedback :error="error" />
    <template #footer>
      <button type="button" data-initial-focus :disabled="busy" @click="closeConfirm">取消</button>
      <button type="button" class="primary" :disabled="busy || Number(versionCode) < minimumBuild" @click="save(true)">
        {{ busy ? '正在发布…' : '确认发布' }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.release-layout { display: grid; gap: 16px; max-inline-size: 48rem; }
.release-panel { display: grid; gap: 12px; padding: clamp(12px, 3vw, 20px); }
.release-panel :is(h2, p) { margin: 0; overflow-wrap: anywhere; }
.release-notes { white-space: pre-wrap; }
.release-hash code { font-size: 0.85em; overflow-wrap: anywhere; }
.release-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.artifact-list { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; }
.artifact-item { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 4px; }
.artifact-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.artifact-fieldset { border: 1px solid var(--border); border-radius: 10px; padding: 12px; display: grid; gap: 12px; margin: 0; }
.artifact-fieldset legend { padding: 0 6px; font-weight: 600; font-size: 0.92rem; }
.artifact-editor { border-top: 1px solid var(--border); padding-top: 10px; display: grid; gap: 8px; }
.artifact-editor:first-of-type { border-top: 0; padding-top: 0; }
.artifact-title { margin: 0; font-weight: 600; font-size: 0.9rem; }
.form-actions { justify-content: end; flex-wrap: wrap; }
@media (max-width: 550px) {
  .release-fields { grid-template-columns: 1fr; }
}
</style>
