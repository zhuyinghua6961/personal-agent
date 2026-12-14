<script setup lang="ts">
import { reactive, ref, useId } from 'vue';
import Modal from '../../components/Modal.vue';
import BillingPriceEditor from './BillingPriceEditor.vue';
import Feedback from '../../components/Feedback.vue';
import { stableIdPattern, type Provider, type Model } from './contracts';

import type { Purpose } from './purposes';

const props = defineProps<{ provider: Provider; model: Model; purpose: Purpose; currency: string; canSync: boolean }>();
const emit = defineEmits<{ close: []; sync: []; save: [providerId: string, model: Model] }>();
const responses = props.provider.protocol === 'openai-responses';
const model = reactive<Model>({ ...props.model });
const manualEfforts = ref([...(props.model.reasoningEfforts ?? [])]);
const deepSeek = !responses && (props.provider.webTools === 'deepseek' ||
  new URL(props.provider.baseUrl).hostname === 'api.deepseek.com');
const qwen = !responses && /^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(new URL(props.provider.baseUrl).hostname);
const efforts = deepSeek ? ['none', 'low', 'high', 'max'] : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const error = ref('');
const formId = useId();
function save() {
  const upstreamModel = model.upstreamModel.trim();
  if (!model.name.trim() || !upstreamModel) return;
  if (upstreamModel !== props.model.upstreamModel && props.provider.models.some((entry) => entry.upstreamModel === upstreamModel)) {
    error.value = '此供应商已配置该上游模型。';
    return;
  }
  const { contextWindow, outputReserve, minimumInputTokens } = model;
  emit('save', props.provider.id, { ...model, name: model.name.trim(), upstreamModel,
    contextWindow: typeof contextWindow === 'number' ? contextWindow : undefined,
    outputReserve: typeof outputReserve === 'number' ? outputReserve : undefined,
    minimumInputTokens: typeof minimumInputTokens === 'number' ? minimumInputTokens : undefined,
    reasoningEfforts: manualEfforts.value.length ? efforts.filter(effort => manualEfforts.value.includes(effort)) : undefined });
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
        <label>预留输出（token）<input v-model="model.outputReserve" type="number" :min="responses ? 16 : 1" max="100000"
          :placeholder="model.defaultOutputReserve ? `自动，上限 ${model.defaultOutputReserve.toLocaleString('zh-CN')}` : '自动'" /></label>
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
        <label v-if="model.upstreamModel === props.model.upstreamModel && model.reasoning?.efforts.length">
          自动识别的推理强度<input :value="model.reasoning.efforts.join('、')" readonly />
        </label>
        <fieldset v-if="!qwen" class="reasoning-efforts" :aria-describedby="formId + '-efforts-help'">
          <legend>手动设置推理强度</legend>
          <p :id="formId + '-efforts-help'" class="muted">勾选供应商支持的档位。全部留空时自动识别。</p>
          <div class="reasoning-options">
            <label v-for="effort in efforts" :key="effort" class="checkbox-row">
              <input v-model="manualEfforts" type="checkbox" :value="effort" />{{ effort }}
            </label>
          </div>
        </fieldset>
      </template>
      <label v-if="purpose.key === 'visionPriority'">图片理解优先级<input v-model="model.visionPriority" type="number" required min="1" max="1000" /></label>
      <label v-if="purpose.key === 'ocrPriority'">OCR 优先级<input v-model="model.ocrPriority" type="number" required min="1" max="1000" /></label>
      <label v-if="purpose.key === 'intentPriority'">意图识别优先级<input v-model="model.intentPriority" type="number" required min="1" max="1000" /></label>
      <BillingPriceEditor v-if="currency && (purpose.key === 'chatEnabled' || model.billingPrice)" :currency="currency"
        :price="model.billingPrice" :can-sync="canSync && model.upstreamModel === props.model.upstreamModel"
        @change="model.billingPrice = $event" @sync="emit('sync')" />
      <label class="checkbox-row"><input v-model="model.enabled" type="checkbox" />启用模型</label>
    </form>
    <template #footer>
      <div class="form-actions"><button type="button" @click="emit('close')">取消</button>
        <button class="primary" :form="formId" :disabled="!model.name.trim() || !model.upstreamModel.trim()">应用到草稿</button>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.reasoning-efforts { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
.reasoning-efforts p { margin: 0.35rem 0 0.5rem; }
.reasoning-options { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; }
</style>
