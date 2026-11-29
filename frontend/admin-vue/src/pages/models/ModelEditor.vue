<script setup lang="ts">
import { computed, reactive, ref, useId } from 'vue';
import Modal from '../../components/Modal.vue';
import Feedback from '../../components/Feedback.vue';
import { stableIdPattern, type Provider, type Model } from './contracts';

const props = defineProps<{ providers: Provider[]; providerId: string; model?: Model }>();
const emit = defineEmits<{ close: []; save: [providerId: string, model: Model] }>();
const providerId = ref(props.providerId || props.providers[0]?.id || '');
const model = reactive<Model>({ id: '', name: '', upstreamModel: '', enabled: true, ...props.model });
const error = ref('');
const formId = useId();
const provider = computed(() => props.providers.find((entry) => entry.id === providerId.value));
function save() {
  if (!provider.value || !model.name.trim() || !model.upstreamModel.trim()) return;
  if (!props.model && provider.value.models.some((entry) => entry.id === model.id)) {
    error.value = '此供应商已有相同的模型 ID。';
    return;
  }
  const { contextWindow, outputReserve, minimumInputTokens } = model;
  emit('save', provider.value.id, { ...model, name: model.name.trim(), upstreamModel: model.upstreamModel.trim(),
    contextWindow: typeof contextWindow === 'number' ? contextWindow : undefined,
    outputReserve: typeof outputReserve === 'number' ? outputReserve : undefined,
    minimumInputTokens: typeof minimumInputTokens === 'number' ? minimumInputTokens : undefined });
}
</script>

<template>
  <Modal :title="props.model ? '编辑模型' : '添加模型'" drawer @close="emit('close')">
    <Feedback :error="error" />
    <form :id="formId" class="stack-form" @submit.prevent="save" @input="error = ''">
      <div class="stack-field">
        <label :for="formId + '-provider'">供应商</label>
        <select :id="formId + '-provider'" v-model="providerId" required :disabled="!!props.model">
          <option v-for="entry in providers" :key="entry.id" :value="entry.id">{{ entry.name }}</option>
        </select>
      </div>
      <label>模型 ID<input v-model="model.id" required :pattern="stableIdPattern" maxlength="128" :readonly="!!props.model" /></label>
      <label>显示名称<input v-model="model.name" required maxlength="200" /></label>
      <label>上游模型<input v-model="model.upstreamModel" required maxlength="200" /></label>
      <label>上下文窗口（token）<input v-model="model.contextWindow" type="number" min="512" max="10000000" placeholder="自动" /></label>
      <label>预留输出（token）<input v-model="model.outputReserve" type="number" min="1" max="100000" placeholder="自动" /></label>
      <div class="stack-field">
        <label :for="formId + '-tokenizer'">计数方式</label>
        <select :id="formId + '-tokenizer'" v-model="model.tokenizer">
          <option :value="undefined">自动</option>
          <option value="o200k_base">o200k_base</option>
          <option value="cl100k_base">cl100k_base</option>
          <option value="utf8">UTF-8 字节估算</option>
        </select>
      </div>
      <label>最少输入（token）<input v-model="model.minimumInputTokens" type="number" min="0" max="100000" placeholder="继承供应商设置" /></label>
      <div class="stack-field">
        <label :for="formId + '-minimum-scope'">最少输入的计数范围</label>
        <select :id="formId + '-minimum-scope'" v-model="model.minimumInputScope">
          <option :value="undefined">继承供应商设置</option>
          <option value="upstream">使用供应商校验</option>
          <option value="all">包含系统消息</option>
          <option value="non-system">仅计算对话消息</option>
        </select>
      </div>
      <template v-if="provider?.webTools">
        <label class="checkbox-row"><input v-model="model.webTools" type="checkbox" />支持联网</label>
        <label v-if="model.webTools" class="checkbox-row"><input v-model="model.webThinking" type="checkbox" />联网时启用深度思考</label>
      </template>
      <label class="checkbox-row"><input v-model="model.enabled" type="checkbox" />启用模型</label>
    </form>
    <template #footer>
      <div class="form-actions"><button type="button" @click="emit('close')">取消</button>
        <button class="primary" :form="formId" :disabled="!model.name.trim() || !model.upstreamModel.trim()">应用到草稿</button>
      </div>
    </template>
  </Modal>
</template>
