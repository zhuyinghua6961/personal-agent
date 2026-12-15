<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { Plus } from 'lucide-vue-next';
import Feedback from '../../components/Feedback.vue';
import Modal from '../../components/Modal.vue';
import type { CatalogModel, Provider } from './contracts';
import { hasPurpose, type Purpose } from './purposes';

const props = defineProps<{ providers: Provider[]; purpose: Purpose }>();
const emit = defineEmits<{ close: []; add: [CatalogModel] }>();
const formId = useId();
const providerId = ref(props.providers[0]?.id ?? '');
const upstreamModel = ref('');
const name = ref('');
const provider = computed(() => props.providers.find(({ id }) => id === providerId.value));
const existing = computed(() => provider.value?.models.find((model) =>
  model.upstreamModel === upstreamModel.value.trim() && hasPurpose(model, props.purpose)));
const reusable = computed(() => provider.value?.models.find((model) => model.upstreamModel === upstreamModel.value.trim()));
const error = computed(() => existing.value ? '此模型已添加到当前用途。' :
  !reusable.value && provider.value?.models.length === 200 ? '此供应商已达到 200 个模型的上限。' : '');

function add() {
  if (!provider.value || !upstreamModel.value.trim() || error.value) return;
  emit('add', { providerId: providerId.value, upstreamModel: upstreamModel.value.trim(),
    name: reusable.value?.name ?? (name.value.trim() || upstreamModel.value.trim()) });
}
</script>

<template>
  <Modal :title="'手动添加 · ' + purpose.label" @close="emit('close')">
    <Feedback :error="error" />
    <form :id="formId" class="stack-form" @submit.prevent="add">
      <div class="stack-field">
        <label :for="formId + '-provider'">供应商</label>
        <select :id="formId + '-provider'" v-model="providerId" required>
          <option v-for="entry in providers" :key="entry.id" :value="entry.id">{{ entry.name }} · {{ entry.id }}</option>
        </select>
      </div>
      <label>上游模型 ID<input v-model="upstreamModel" maxlength="200" required data-initial-focus /></label>
      <label>显示名称<input v-if="reusable" :value="reusable.name" readonly />
        <input v-else v-model="name" maxlength="200" placeholder="默认使用模型 ID" />
      </label>
    </form>
    <template #footer>
      <div class="form-actions">
        <button type="button" @click="emit('close')">取消</button>
        <button class="primary" :form="formId" :disabled="!upstreamModel.trim() || !!error"><Plus :size="15" aria-hidden="true" />添加到草稿</button>
      </div>
    </template>
  </Modal>
</template>
