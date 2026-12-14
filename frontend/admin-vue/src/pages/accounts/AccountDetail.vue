<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { RefreshCw, Save } from 'lucide-vue-next';
import { ApiError, dateLabel, errorMessage, payload } from '../../api';
import { account, api, refreshIdentity } from '../../session';
import Feedback from '../../components/Feedback.vue';
import Modal from '../../components/Modal.vue';
import AccountWallet from './AccountWallet.vue';
import { accountPath, roleLabels, statusLabels, type Account } from './contracts';

const props = defineProps<{ id: string; owner: boolean }>();
const emit = defineEmits<{ close: []; updated: [] }>();
const row = shallowRef<Account>();
const role = ref<Account['role']>('user');
const status = ref<Account['status']>('active');
const reason = ref('');
const loading = ref(true);
const busy = ref(false);
const walletBusy = ref(false);
const error = ref('');
const notice = ref('');
const controller = new AbortController();
const path = accountPath + '/' + encodeURIComponent(props.id);
const changed = computed(() => row.value && (row.value.role !== role.value || row.value.status !== status.value));

function adopt(value: Account) {
  row.value = value;
  role.value = value.role;
  status.value = value.status;
  reason.value = '';
}
async function load() {
  loading.value = true;
  error.value = '';
  try {
    adopt(await api<Account>(path, { signal: controller.signal }));
  } catch (failure) {
    if (!controller.signal.aborted) error.value = errorMessage(failure);
  } finally {
    loading.value = false;
  }
}
onMounted(load);
onUnmounted(() => controller.abort());

async function save() {
  const current = row.value;
  if (!current || busy.value || !changed.value || !reason.value.trim()) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    adopt(await api<Account>(path, payload('PATCH', {
      revision: current.revision, reason: reason.value.trim(),
      ...(role.value !== current.role && { role: role.value }),
      ...(status.value !== current.status && { status: status.value }),
    })));
    notice.value = '账号已更新。';
    emit('updated');
    if (account.value?.id === props.id) await refreshIdentity();
  } catch (failure) {
    if (failure instanceof ApiError && failure.code === 'REVISION_CONFLICT') {
      row.value = undefined;
      await load();
      emit('updated');
    }
    error.value = error.value || errorMessage(failure);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal title="账号详情" :busy="busy || walletBusy" @close="emit('close')">
    <Feedback :error="error" :notice="notice" />
    <p v-if="loading" class="muted" role="status">正在加载详情…</p>
    <template v-else-if="row">
      <dl class="metadata">
        <dt>账号 ID</dt><dd class="mono">{{ row.id }}</dd>
        <dt>邮箱</dt><dd>{{ row.email ?? '—' }}</dd>
        <dt>创建时间</dt><dd>{{ dateLabel(row.createdAt) }}</dd>
        <dt>最近登录</dt><dd>{{ dateLabel(row.lastLoginAt) }}</dd>
        <dt>角色</dt><dd>{{ roleLabels[row.role] }}</dd>
        <dt>状态</dt><dd><span class="badge state-dot" :class="row.status === 'active' ? 'green' : 'amber'">{{ statusLabels[row.status] }}</span></dd>
      </dl>
      <form v-if="owner" class="stack-form separated" @submit.prevent="save">
        <div class="form-grid">
          <label>调整角色<select v-model="role" :disabled="busy"><option v-for="(label, value) in roleLabels" :key="value" :value="value">{{ label }}</option></select></label>
          <label>调整状态<select v-model="status" :disabled="busy"><option v-for="(label, value) in statusLabels" :key="value" :value="value">{{ label }}</option></select></label>
        </div>
        <label>操作原因<textarea v-model="reason" required maxlength="500" rows="3" :disabled="busy" /></label>
        <div class="form-actions">
          <button type="button" :disabled="busy || walletBusy" @click="emit('close')">关闭</button>
          <button class="primary" :disabled="busy || walletBusy || !changed || !reason.trim()"><Save :size="15" aria-hidden="true" />{{ busy ? '正在保存…' : '保存变更' }}</button>
        </div>
      </form>
      <AccountWallet v-if="owner && account?.billing?.wallet" :id="id" @busy="walletBusy = $event" />
    </template>
    <button v-else type="button" @click="load"><RefreshCw :size="14" aria-hidden="true" />重新加载</button>
  </Modal>
</template>
