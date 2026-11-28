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
  emit('save', provider.value.id, { ...model, name: model.name.trim(), upstreamModel: model.upstreamModel.trim() });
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
      <label class="checkbox-row"><input v-model="model.enabled" type="checkbox" />启用模型</label>
    </form>
    <template #footer>
      <div class="form-actions"><button type="button" @click="emit('close')">取消</button>
        <button class="primary" :form="formId" :disabled="!model.name.trim() || !model.upstreamModel.trim()">应用到草稿</button>
      </div>
    </template>
  </Modal>
</template>
