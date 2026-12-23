<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { GitPullRequest, Plug, RefreshCw } from 'lucide-vue-next';
import Feedback from '../components/Feedback.vue';
import LimitSettings from '../components/LimitSettings.vue';
import PageHeading from '../components/PageHeading.vue';
import MCPCatalogRefresh from './MCPCatalogRefresh.vue';
import { errorMessage, payload } from '../api';
import { api } from '../session';

type Template = { enabled: boolean; revision: number };
const path = '/v1/admin/mcp-templates';
const template = ref<Template>();
const busy = ref(false);
const error = ref('');
const notice = ref('');

async function run(save = false) {
  if (busy.value || save && !template.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const current = template.value;
    template.value = save && current ? await api<Template>(path + '/github', payload('PUT', {
      enabled: !current.enabled, revision: current.revision,
    })) : await api<Template>(path);
    if (save) notice.value = template.value.enabled ? 'GitHub 模板已发布。' : 'GitHub 模板已停用。';
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}
onMounted(() => run());
</script>

<template>
  <section>
    <PageHeading title="MCP 模板" />
    <LimitSettings embedded path="/v1/admin/mcp-call-settings" title="MCP 调用"
      label="单次工具结果上限（KiB）" :max="4096"
      hint="默认 1024 KiB。保存后对新调用生效，普通对话和主、子 Agent 共用。送入模型的内容仍受模型上下文限制。" />
    <MCPCatalogRefresh />
    <Feedback :error="error" :notice="notice" />
    <p v-if="busy && !template" class="list-state" role="status">正在加载 MCP 模板…</p>
    <button v-if="!template && !busy" type="button" @click="run()"><RefreshCw :size="15" aria-hidden="true" />重新加载</button>
    <section v-if="template" class="surface settings-panel">
      <div class="section-heading">
        <h2 class="inline-heading"><Plug :size="16" aria-hidden="true" />GitHub</h2>
        <span class="badge" :class="template.enabled ? 'green' : 'gray'">{{ template.enabled ? '已发布' : '已停用' }}</span>
      </div>
      <p class="muted">用户使用自己的访问令牌连接 GitHub。停用后已有连接需重新测试才能使用。</p>
      <p class="inline-heading"><GitPullRequest :size="15" aria-hidden="true" />只读工具包括查询 Issue、列出 PR 和读取 PR</p>
      <div class="section-heading">
        <button type="button" :class="{ primary: !template.enabled }" :disabled="busy" @click="run(true)">
          {{ busy ? '正在处理…' : template.enabled ? '停用模板' : '发布模板' }}
        </button>
        <button v-if="error" type="button" :disabled="busy" @click="run()">刷新状态</button>
      </div>
    </section>
  </section>
</template>
