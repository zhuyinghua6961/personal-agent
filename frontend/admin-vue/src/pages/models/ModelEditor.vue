<script setup lang="ts">
import { computed, reactive, ref, useId } from 'vue';
import Modal from '../../components/Modal.vue';
import Feedback from '../../components/Feedback.vue';
import { stableIdPattern, type Provider, type Model } from './contracts';

import type { Purpose } from './purposes';

const props = defineProps<{ provider: Provider; model: Model; purpose: Purpose }>();
const emit = defineEmits<{ close: []; save: [providerId: string, model: Model] }>();
const responses = props.provider.protocol === 'openai-responses';
const thinking = !responses || props.model.thinking?.protocol === 'openai' ? props.model.thinking : undefined;
const model = reactive<Model>({ ...props.model, thinking: thinking && {
  ...thinking, modes: [...thinking.modes], efforts: thinking.efforts && [...thinking.efforts],
} });
const error = ref('');
const formId = useId();
const thinkingProtocol = computed({
  get: () => model.thinking?.protocol ?? '',
  set: (protocol: '' | NonNullable<Model['thinking']>['protocol']) => {
    model.thinking = protocol ? { protocol, modes: responses ? ['enabled'] : ['enabled', 'disabled'], efforts: [] } : undefined;
  },
});
const efforts = computed(() => model.thinking?.protocol === 'deepseek' ? ['high', 'max']
  : model.thinking?.protocol === 'openai' ? ['minimal', 'low', 'medium', 'high', 'xhigh'] : []);
const thinkingModes = [{ value: 'enabled', label: '开启' }, { value: 'disabled', label: '关闭' }];
function save() {
  const upstreamModel = model.upstreamModel.trim();
  if (!model.name.trim() || !upstreamModel) return;
  if (upstreamModel !== props.model.upstreamModel && props.provider.models.some((entry) => entry.upstreamModel === upstreamModel)) {
    error.value = '此供应商已配置该上游模型。';
    return;
  }
  const { thinking } = model;
  if (thinking && !thinking.modes.length) {
    error.value = '请选择至少一种支持的思考模式。';
    return;
  }
  const { contextWindow, outputReserve, minimumInputTokens } = model;
  emit('save', props.provider.id, { ...model, name: model.name.trim(), upstreamModel,
    thinking: thinking && { ...thinking,
      defaultMode: thinking.defaultMode && thinking.modes.includes(thinking.defaultMode) ? thinking.defaultMode : undefined,
      defaultEffort: thinking.defaultEffort && thinking.efforts?.includes(thinking.defaultEffort) ? thinking.defaultEffort : undefined },
    contextWindow: typeof contextWindow === 'number' ? contextWindow : undefined,
    outputReserve: typeof outputReserve === 'number' ? outputReserve : undefined,
    minimumInputTokens: typeof minimumInputTokens === 'number' ? minimumInputTokens : undefined });
}
</script>

<template>
  <Modal :title="'编辑模型 · ' + purpose.label" @close="emit('close')">
    <Feedback :error="error" />
    <form :id="formId" class="stack-form" @submit.prevent="save" @input="error = ''">
      <label>供应商<input :value="provider.name + ' · ' + provider.id" readonly /></label>
      <label>模型 ID<input v-model="model.id" :pattern="stableIdPattern" readonly /></label>
      <label>显示名称<input v-model="model.name" required maxlength="200" data-initial-focus /></label>
      <label>上游模型<input v-model="model.upstreamModel" required maxlength="200" /></label>
      <template v-if="purpose.connected">
        <label>上下文窗口（token）<input v-model="model.contextWindow" type="number" min="512" max="10000000" placeholder="自动" /></label>
        <label>预留输出（token）<input v-model="model.outputReserve" type="number" :min="responses ? 16 : 1" max="100000" placeholder="自动" /></label>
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
        <template v-if="provider.webTools === (responses ? 'openai' : 'deepseek')">
          <label class="checkbox-row"><input v-model="model.webTools" type="checkbox" />支持联网</label>
          <label v-if="!responses && model.webTools" class="checkbox-row"><input v-model="model.webThinking" type="checkbox" />联网时启用深度思考</label>
        </template>
        <fieldset class="stack-form">
          <legend>每轮思考</legend>
          <label>供应商参数协议<select v-model="thinkingProtocol">
            <option value="">沿用模型设置</option>
            <option v-if="!responses" value="deepseek">DeepSeek · thinking</option>
            <option v-if="!responses" value="qwen">通义千问 · enable_thinking</option>
            <option value="openai">{{ responses ? 'OpenAI · reasoning.effort' : 'OpenAI · reasoning_effort' }}</option>
          </select></label>
          <template v-if="model.thinking">
            <label v-if="responses" class="checkbox-row"><input v-model="model.thinking.summary" type="checkbox" />请求供应商公开推理摘要</label>
            <label v-for="item in thinkingModes" :key="item.value" class="checkbox-row">
              <input v-model="model.thinking.modes" type="checkbox" :value="item.value" />允许用户{{ item.label }}
            </label>
            <label>默认思考模式<select v-model="model.thinking.defaultMode">
              <option :value="undefined">供应商／联网默认</option>
              <option v-for="item in thinkingModes.filter(({ value }) => model.thinking?.modes.includes(value))" :key="item.value" :value="item.value">{{ item.label }}</option>
            </select></label>
            <label v-for="effort in efforts" :key="effort" class="checkbox-row">
              <input v-model="model.thinking.efforts" type="checkbox" :value="effort" />允许强度 {{ effort }}
            </label>
            <label v-if="model.thinking.efforts?.length">默认推理强度<select v-model="model.thinking.defaultEffort">
              <option :value="undefined">供应商默认</option>
              <option v-for="effort in model.thinking.efforts" :key="effort" :value="effort">{{ effort }}</option>
            </select></label>
          </template>
        </fieldset>
      </template>
      <label v-if="purpose.key === 'ocrPriority'">OCR 优先级<input v-model="model.ocrPriority" type="number" required min="1" max="1000" /></label>
      <label v-if="purpose.key === 'intentPriority'">意图识别优先级<input v-model="model.intentPriority" type="number" required min="1" max="1000" /></label>
      <label class="checkbox-row"><input v-model="model.enabled" type="checkbox" />启用模型</label>
    </form>
    <template #footer>
      <div class="form-actions"><button type="button" @click="emit('close')">取消</button>
        <button class="primary" :form="formId" :disabled="!model.name.trim() || !model.upstreamModel.trim()">应用到草稿</button>
      </div>
    </template>
  </Modal>
</template>
