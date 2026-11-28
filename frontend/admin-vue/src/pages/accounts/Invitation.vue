<script setup lang="ts">
import { ref, shallowRef, watch } from 'vue';
import { MailPlus } from 'lucide-vue-next';
import { ApiError, errorMessage, payload } from '../../api';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';
import Modal from '../../components/Modal.vue';
import { invitationLabels, invitationPath, type Invitation } from './contracts';

const emit = defineEmits<{ close: [] }>();
const email = ref('');
const lookupId = ref('');
const result = shallowRef<Invitation>();
const busy = ref(false);
const error = ref('');
const read = (id: string, signal?: AbortSignal) => api<Invitation>(invitationPath + '/' + encodeURIComponent(id), { signal });

watch(result, (value, _, onCleanup) => {
  if (!value || !['pending', 'sent'].includes(value.status)) return;
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout>;
  async function poll(id: string) {
    try {
      const latest = await read(id, controller.signal);
      if (controller.signal.aborted) return;
      error.value = '';
      if (latest.status !== result.value?.status) {
        result.value = latest;
        return;
      }
    } catch (failure) {
      if (controller.signal.aborted) return;
      error.value = errorMessage(failure);
      if (failure instanceof ApiError && [401, 403, 404].includes(failure.status)) return;
    }
    timeout = setTimeout(() => void poll(id), 2_000);
  }
  timeout = setTimeout(() => void poll(value.id), 1_000);
  onCleanup(() => { clearTimeout(timeout); controller.abort(); });
});

async function submit(lookup: boolean) {
  if (busy.value) return;
  busy.value = true;
  result.value = undefined;
  error.value = '';
  try {
    result.value = lookup ? await read(lookupId.value.trim()) :
      await api<Invitation>(invitationPath, payload('POST', { email: email.value.trim() }));
    lookupId.value = result.value.id;
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal title="邀请账号" :busy="busy" @close="emit('close')">
    <Feedback :error="error" />
    <form class="stack-form" @submit.prevent="submit(false)">
      <label>邮箱<input v-model="email" type="email" autocomplete="email" required maxlength="254" :disabled="busy" /></label>
      <div class="form-actions"><button class="primary" :disabled="busy"><MailPlus :size="16" />发送邀请</button></div>
    </form>
    <form class="stack-form separated" @submit.prevent="submit(true)">
      <label>邀请 ID<input v-model="lookupId" required maxlength="36" :disabled="busy" /></label>
      <div class="form-actions"><button :disabled="busy || !lookupId.trim()">查询状态</button></div>
    </form>
    <dl v-if="result" class="metadata" aria-live="polite">
      <dt>邀请 ID</dt><dd>{{ result.id }}</dd>
      <dt>状态</dt><dd>{{ invitationLabels[result.status] }}</dd>
    </dl>
  </Modal>
</template>
