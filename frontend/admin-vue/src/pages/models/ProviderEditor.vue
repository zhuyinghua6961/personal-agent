<script setup lang="ts">
import { ref } from 'vue';
import Modal from '../../components/Modal.vue';
import Feedback from '../../components/Feedback.vue';
import { stableIdPattern, type Provider } from './contracts';

const props = defineProps<{ providers: Provider[] }>();
const emit = defineEmits<{ close: []; save: [Provider] }>();
const id = ref('');
const name = ref('');
const baseUrl = ref('');
const error = ref('');
function save() {
  if (props.providers.some((entry) => entry.id === id.value)) {
    error.value = '此供应商 ID 已存在。';
    return;
  }
  if (name.value.trim()) emit('save', {
    id: id.value, name: name.value.trim(), baseUrl: baseUrl.value.trim(), hasApiKey: false,
    protocol: 'openai-compatible', models: [],
  });
}
</script>

<template>
  <Modal title="添加供应商" @close="emit('close')">
    <Feedback :error="error" />
    <form class="stack-form" @submit.prevent="save" @input="error = ''">
      <label>供应商 ID<input v-model="id" required :pattern="stableIdPattern" maxlength="128" /></label>
      <label>显示名称<input v-model="name" required maxlength="200" /></label>
      <label>Base URL<input v-model="baseUrl" type="url" required maxlength="2048" /></label>
      <div class="form-actions"><button type="button" @click="emit('close')">取消</button>
        <button class="primary" :disabled="!name.trim()">应用到草稿</button>
      </div>
    </form>
  </Modal>
</template>
