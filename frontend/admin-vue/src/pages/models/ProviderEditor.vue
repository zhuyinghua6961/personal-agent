<script setup lang="ts">
import { reactive, ref, useId } from 'vue';
import Modal from '../../components/Modal.vue';
import Feedback from '../../components/Feedback.vue';
import { providerOrigin, stableIdPattern, type Provider } from './contracts';

const props = defineProps<{ providers: Provider[]; provider?: Provider; editable: boolean; hasKey?: boolean; pendingKey?: boolean }>();
const emit = defineEmits<{ close: []; save: [Provider, string]; remove: [] }>();
const provider = reactive<Provider>(props.provider ? { ...props.provider } : {
  id: '', name: '', baseUrl: '', hasApiKey: false, protocol: 'openai-compatible', models: [],
});
const apiKey = ref('');
const error = ref('');
const formId = useId();
function save() {
  if (!props.provider && props.providers.some((entry) => entry.id === provider.id)) {
    error.value = '此供应商 ID 已存在。';
    return;
  }
  if (!providerOrigin(provider.baseUrl)) {
    error.value = '请输入有效的 HTTP 或 HTTPS Base URL。';
    return;
  }
  const webTools = provider.webTools === (provider.protocol === 'openai-responses' ? 'openai' : 'deepseek')
    ? provider.webTools : undefined;
  if (provider.name.trim()) emit('save', { ...provider, webTools, name: provider.name.trim(), baseUrl: provider.baseUrl.trim() }, apiKey.value);
}
</script>

<template>
  <Modal :title="props.provider ? '连接设置' : '添加供应商'" @close="emit('close')">
    <Feedback :error="error" />
    <form :id="formId" class="stack-form" @submit.prevent="editable && save()" @input="error = ''">
      <label>供应商 ID<input v-model="provider.id" required :pattern="stableIdPattern" maxlength="128" :readonly="!!props.provider"
        :data-initial-focus="!props.provider || undefined" /></label>
      <label>显示名称<input v-model="provider.name" required maxlength="200" :readonly="!editable"
        :data-initial-focus="!!props.provider && editable || undefined" /></label>
      <div class="stack-field">
        <label :for="formId + '-protocol'">协议</label>
        <select :id="formId + '-protocol'" v-model="provider.protocol" :disabled="!editable" @change="provider.webTools = undefined">
          <option value="openai-compatible">OpenAI Chat Completions</option>
          <option value="openai-responses">OpenAI Responses</option>
        </select>
      </div>
      <label>Base URL<input v-model="provider.baseUrl" type="url" required maxlength="2048" :readonly="!editable" /></label>
      <label v-if="editable">API Key<input v-model="apiKey" type="password" autocomplete="new-password" maxlength="8192" pattern="[!-~]+"
        :required="!props.provider" :placeholder="hasKey || pendingKey ? '留空保留当前密钥' : '输入 API Key'" /></label>
      <span v-if="props.provider" class="muted">API Key · {{ pendingKey ? '待保存' : hasKey ? '已配置' : '未配置' }}</span>
      <label v-if="props.provider || provider.protocol === 'openai-responses'">联网协议<select v-model="provider.webTools" :disabled="!editable">
        <option :value="undefined">未启用</option>
        <option v-if="provider.protocol === 'openai-compatible'" value="deepseek">DeepSeek Web Tools</option>
        <option v-else value="openai">OpenAI Web Search</option>
      </select></label>
      <label v-if="props.provider && editable" class="checkbox-row"><input type="checkbox" :checked="provider.enabled !== false"
        @change="provider.enabled = ($event.target as HTMLInputElement).checked" />启用供应商</label>
    </form>
    <template #footer>
      <div class="form-actions provider-editor-actions">
        <button v-if="props.provider && editable" type="button" class="text-button danger-text"
          @click="emit('remove')">移除供应商</button>
        <button type="button" @click="emit('close')">{{ editable ? '取消' : '关闭' }}</button>
        <button v-if="editable" class="primary" :form="formId" :disabled="!provider.name.trim()">{{ props.provider ? '应用到草稿' : '保存并获取模型' }}</button>
      </div>
    </template>
  </Modal>
</template>
