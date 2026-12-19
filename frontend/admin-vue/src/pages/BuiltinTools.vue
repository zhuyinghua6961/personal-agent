<script setup lang="ts">
import FeatureSettings from '../components/FeatureSettings.vue';
import { computed, onMounted, ref } from 'vue';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  FileCode2,
  Globe,
  KeyRound,
  LoaderCircle,
  Mic,
  Play,
  RefreshCw,
  Save,
  ScanText,
  XCircle,
} from 'lucide-vue-next';
import { dateLabel, errorMessage, payload } from '../api';
import Feedback from '../components/Feedback.vue';
import PageHeading from '../components/PageHeading.vue';
import { account, api } from '../session';

type Kind = 'ocr' | 'search' | 'fetch' | 'asr';
type TestResult = { kind: Kind; ok: boolean; testedAt: string; durationMs: number; errorCode: string; currentCredential: boolean };
type Settings = { hasApiKey: boolean; tests: TestResult[] };
const path = '/v1/admin/builtin-tools';
const capabilities = [
  { id: 'ocr', name: 'OCR', icon: ScanText, description: '识别图片与 PDF 扫描页中的文字。' },
  { id: 'asr', name: '语音识别', icon: Mic, description: '将聊天输入框录制的语音转写为文字。' },
  { id: 'search', name: '网页搜索', icon: Globe, description: '按查询返回网页标题、链接和摘要。' },
  { id: 'fetch', name: '网页抓取', icon: FileCode2, description: '读取公开网页，并将正文转换为 Markdown。' },
] as const;
const failureLabels: Record<string, string> = {
  BUILTIN_KEY_REQUIRED: '请先配置 API Key',
  BUILTIN_AUTH_FAILED: 'API Key 验证失败',
  BUILTIN_INSUFFICIENT_BALANCE: '账户余额不足',
  BUILTIN_RATE_LIMITED: 'DeepSeek 请求限流',
  BUILTIN_TIMEOUT: 'DeepSeek 响应超时',
  ASR_EMPTY: '未识别到文字',
  BUILTIN_UNAVAILABLE: 'DeepSeek 服务暂时不可用',
  BUILTIN_EMPTY_PAGE: '网页没有可读取的正文',
  BUILTIN_FETCH_FAILED: '网页无法读取',
  OCR_OUTPUT_TRUNCATED: '识别结果未完整返回',
};
const settings = ref<Settings>();
const results = computed(() => Object.fromEntries(settings.value?.tests.map((result) => [result.kind, result]) ?? []) as Partial<Record<Kind, TestResult>>);
const owner = computed(() => account.value?.role === 'owner');
const apiKey = ref('');
const busy = ref<'load' | 'save' | Kind>();
const error = ref('');
const notice = ref('');

async function run(action: NonNullable<typeof busy.value>, work: () => Promise<void>) {
  if (busy.value) return;
  busy.value = action;
  error.value = '';
  notice.value = '';
  try {
    await work();
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = undefined;
  }
}

const load = () => run('load', async () => { settings.value = await api<Settings>(path); });
const save = () => run('save', async () => {
  await api(path + '/credential', payload('PUT', { apiKey: apiKey.value.trim() }));
  apiKey.value = '';
  settings.value = await api<Settings>(path);
  notice.value = '密钥设置已保存。';
});
const test = (kind: Kind) => run(kind, async () => {
  const result = await api<TestResult>(path + '/' + kind + '/test', payload('POST', {}));
  if (settings.value) settings.value.tests = [...settings.value.tests.filter((entry) => entry.kind !== kind), result];
  notice.value = capabilities.find((capability) => capability.id === kind)?.name +
    (result.ok ? '测试通过。' : '测试失败。');
});
onMounted(load);
</script>

<template>
  <section>
    <PageHeading title="内置能力" />
    <FeatureSettings v-if="owner" :features="['chat_follow_ups', 'document_exports', 'table_transform']" />
    <Feedback :error="error" :notice="notice" />
    <p v-if="!settings && busy" class="list-state" role="status"><LoaderCircle class="spin" :size="18" aria-hidden="true" />正在加载内置能力…</p>
    <button v-if="!settings && !busy" type="button" @click="load"><RefreshCw :size="15" aria-hidden="true" />重新加载</button>
    <div v-if="settings" class="builtin-tools">
      <section class="surface settings-panel" aria-labelledby="builtin-key-heading">
        <div class="section-heading">
          <h2 id="builtin-key-heading" class="inline-heading"><KeyRound :size="16" aria-hidden="true" />DeepSeek 官方 API Key</h2>
          <span class="badge" :class="settings.hasApiKey ? 'green' : 'amber'">
            <CheckCircle2 v-if="settings.hasApiKey" :size="13" aria-hidden="true" />
            <AlertCircle v-else :size="13" aria-hidden="true" />
            {{ settings.hasApiKey ? '已配置' : '未配置' }}
          </span>
        </div>
        <p class="muted">{{ settings.hasApiKey ? '已配置' : '未配置' }} · 所有内置能力共用</p>
        <form v-if="owner" class="stack-form" autocomplete="off" @submit.prevent="save">
          <label>{{ settings.hasApiKey ? '替换密钥' : '输入密钥' }}
            <input v-model="apiKey" name="apiKey" type="password" maxlength="8192"
              autocomplete="new-password" spellcheck="false" placeholder="sk-..."
              :aria-describedby="settings.hasApiKey ? 'builtin-key-hint' : undefined" />
          </label>
          <small v-if="settings.hasApiKey" id="builtin-key-hint" class="muted">留空保存会保留现有密钥。</small>
          <div class="form-actions">
            <button class="primary" :disabled="!!busy">
              <LoaderCircle v-if="busy === 'save'" class="spin" :size="15" aria-hidden="true" />
              <Save v-else :size="15" aria-hidden="true" />
              {{ busy === 'save' ? '正在保存…' : '保存密钥' }}
            </button>
          </div>
        </form>
        <p v-else class="muted">由所有者管理密钥并运行测试。</p>
      </section>
      <section class="surface settings-panel" aria-labelledby="builtin-capability-heading">
        <h2 id="builtin-capability-heading">能力与测试</h2>
        <ul class="builtin-capabilities">
          <li v-for="capability in capabilities" :key="capability.id">
            <div class="capability-lead">
              <span class="capability-icon" aria-hidden="true">
                <component :is="capability.icon" :size="18" />
              </span>
              <div class="builtin-capability-details">
                <div class="capability-title-row">
                  <h3>{{ capability.name }}</h3>
                  <span v-if="results[capability.id]" class="badge" :class="results[capability.id]?.ok ? 'green' : 'red'">
                    <CheckCircle2 v-if="results[capability.id]?.ok" :size="12" aria-hidden="true" />
                    <XCircle v-else :size="12" aria-hidden="true" />
                    {{ results[capability.id]?.ok ? '通过' : failureLabels[results[capability.id]?.errorCode ?? ''] ?? '调用失败' }}
                  </span>
                  <span v-else class="badge gray"><Clock :size="12" aria-hidden="true" />尚未测试</span>
                </div>
                <p>{{ capability.description }}</p>
                <code class="endpoint-chip mono">POST https://api.deepseek.com/v1/tools/{{ capability.id }}</code>
                <p v-if="results[capability.id]" class="muted capability-meta">
                  {{ dateLabel(results[capability.id]?.testedAt) }} · {{ results[capability.id]?.durationMs }} ms
                  <template v-if="!results[capability.id]?.currentCredential"> · 使用上一份密钥</template>
                </p>
              </div>
            </div>
            <button v-if="owner" type="button" :aria-label="'测试' + capability.name"
              :disabled="!!busy || !settings.hasApiKey" @click="test(capability.id)">
              <LoaderCircle v-if="busy === capability.id" class="spin" :size="14" aria-hidden="true" />
              <Play v-else :size="14" aria-hidden="true" />
              {{ busy === capability.id ? '测试中…' : '运行测试' }}
            </button>
          </li>
        </ul>
      </section>
    </div>
  </section>
</template>

<style scoped>
.builtin-tools { display: grid; gap: 16px; max-width: 920px; }
.builtin-tools form { max-width: 470px; }
.builtin-tools p { margin: 0 0 10px; }
.inline-heading { display: inline-flex; align-items: center; gap: 8px; margin: 0 !important; }
.builtin-capabilities { list-style: none; margin: 0; padding: 0; }
.builtin-capabilities li {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 16px 0;
  border-top: 1px solid var(--border);
}
.builtin-capabilities li:last-child { padding-bottom: 0; }
.capability-lead { display: flex; align-items: flex-start; gap: 12px; flex: 1; min-width: min(100%, 260px); }
.capability-icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  flex: none;
  border-radius: var(--control-radius);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  color: var(--text);
}
.builtin-capability-details { min-width: 0; flex: 1; }
.capability-title-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 5px; }
.builtin-capability-details h3 { margin: 0; font-size: 14.5px; }
.builtin-capability-details p { margin: 4px 0; font-size: 13.5px; }
.endpoint-chip {
  display: inline-block;
  max-width: 100%;
  overflow-wrap: anywhere;
  margin: 6px 0;
  padding: 3px 8px;
  border-radius: var(--radius-xs);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  color: var(--secondary);
  font-size: 12px;
}
.capability-meta { font-size: 12.5px !important; font-variant-numeric: tabular-nums; }
</style>
