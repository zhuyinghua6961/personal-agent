<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { dateLabel, errorMessage, payload } from '../api';
import Feedback from '../components/Feedback.vue';
import PageHeading from '../components/PageHeading.vue';
import { account, api } from '../session';

type Kind = 'ocr' | 'search' | 'fetch' | 'asr';
type TestResult = { kind: Kind; ok: boolean; testedAt: string; durationMs: number; errorCode: string; currentCredential: boolean };
type Settings = { hasApiKey: boolean; tests: TestResult[] };
const path = '/v1/admin/builtin-tools';
const capabilities = [
  { id: 'ocr', name: 'OCR', description: '识别图片与 PDF 扫描页中的文字。' },
  { id: 'asr', name: '语音识别', description: '将聊天输入框录制的语音转写为文字。' },
  { id: 'search', name: '网页搜索', description: '按查询返回网页标题、链接和摘要。' },
  { id: 'fetch', name: '网页抓取', description: '读取公开网页，并将正文转换为 Markdown。' },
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
    <Feedback :error="error" :notice="notice" />
    <p v-if="!settings && busy" class="list-state" role="status">正在加载内置能力…</p>
    <button v-if="!settings && !busy" type="button" @click="load">重新加载</button>
    <div v-if="settings" class="builtin-tools">
      <section class="surface settings-panel" aria-labelledby="builtin-key-heading">
        <h2 id="builtin-key-heading">DeepSeek 官方 API Key</h2>
        <p class="muted">{{ settings.hasApiKey ? '已配置' : '未配置' }} · 所有内置能力共用</p>
        <form v-if="owner" class="stack-form" autocomplete="off" @submit.prevent="save">
          <label>{{ settings.hasApiKey ? '替换密钥' : '输入密钥' }}
            <input v-model="apiKey" name="apiKey" type="password" maxlength="8192"
              autocomplete="new-password" spellcheck="false"
              :aria-describedby="settings.hasApiKey ? 'builtin-key-hint' : undefined" />
          </label>
          <small v-if="settings.hasApiKey" id="builtin-key-hint" class="muted">留空保存会保留现有密钥。</small>
          <div class="form-actions"><button class="primary" :disabled="!!busy">{{ busy === 'save' ? '正在保存…' : '保存密钥' }}</button></div>
        </form>
        <p v-else class="muted">由所有者管理密钥并运行测试。</p>
      </section>
      <section class="surface settings-panel" aria-labelledby="builtin-capability-heading">
        <h2 id="builtin-capability-heading">能力与测试</h2>
        <ul class="builtin-capabilities">
          <li v-for="capability in capabilities" :key="capability.id">
            <div class="builtin-capability-details">
              <h3>{{ capability.name }}</h3>
              <p>{{ capability.description }}</p>
              <code>POST https://api.deepseek.com/v1/tools/{{ capability.id }}</code>
              <p v-if="results[capability.id]" class="muted">
                {{ results[capability.id]?.ok ? '通过' : failureLabels[results[capability.id]?.errorCode ?? ''] ?? '调用失败' }}
                · {{ dateLabel(results[capability.id]?.testedAt) }} · {{ results[capability.id]?.durationMs }} ms
                <template v-if="!results[capability.id]?.currentCredential"> · 使用上一份密钥</template>
              </p>
              <p v-else class="muted">尚未测试</p>
            </div>
            <button v-if="owner" type="button" :aria-label="'测试' + capability.name"
              :disabled="!!busy || !settings.hasApiKey" @click="test(capability.id)">
              {{ busy === capability.id ? '测试中…' : '运行测试' }}
            </button>
          </li>
        </ul>
      </section>
    </div>
  </section>
</template>

<style scoped>
.builtin-tools { display: grid; gap: 14px; max-width: 900px; }
.builtin-tools form { max-width: 470px; }
.builtin-tools p { margin: 0 0 10px; }
.builtin-capabilities { list-style: none; margin: 0; padding: 0; }
.builtin-capabilities li {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  padding: 14px 0;
  border-top: 1px solid var(--border);
}
.builtin-capabilities li:last-child { padding-bottom: 0; }
.builtin-capability-details { min-width: 0; }
.builtin-capability-details h3 { margin: 0 0 5px; font-size: 15px; }
.builtin-capability-details p { margin: 4px 0; }
.builtin-capability-details code { display: block; overflow-wrap: anywhere; margin: 6px 0; }
</style>
