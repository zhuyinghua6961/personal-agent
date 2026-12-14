<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue';
import { Ban, Check, Search } from 'lucide-vue-next';
import { dateLabel, errorMessage, payload } from '../../api';
import { api } from '../../session';
import { usePage } from '../../paging';
import Modal from '../../components/Modal.vue';
import Feedback from '../../components/Feedback.vue';
import RecordTable from '../../components/RecordTable.vue';
import ListState from '../../components/ListState.vue';
import Pager from '../../components/Pager.vue';

const props = defineProps<{ batchId: string; name: string }>();
const emit = defineEmits<{ close: []; updated: [] }>();
type Code = { id: string; masked: string; status: keyof typeof statusLabels; accountId: string | null; redeemedAt: string | null; entryId: string | null };
const statusLabels = { available: '可用', redeemed: '已核销', disabled: '已停用', expired: '已过期' };
const path = '/v1/admin/billing/redemption-codes';
const { items, loading, error, number, hasPrevious, hasNext, previous, next, refresh, reset } = usePage<Code>(path);
const selected = shallowRef(new Set<string>());
const status = ref('');
const accountId = ref('');
const date = ref('');
const busy = ref(false);
const failure = ref('');
const notice = ref('');
const confirm = ref<{ ids: string[]; key: string }>();
const confirmButton = ref<HTMLButtonElement>();
const focusFilter = ref<HTMLSelectElement>();
const count = computed(() => selected.value.size);

function filter() {
  const params = new URLSearchParams({ batchId: props.batchId, status: status.value, accountId: accountId.value.trim() });
  if (date.value) {
    const from = new Date(date.value + 'T00:00:00');
    const to = new Date(from);
    to.setDate(to.getDate() + 1);
    params.set('from', from.toISOString());
    params.set('to', to.toISOString());
  }
  reset(params.toString());
}
filter();

function choose(id: string, checked: boolean) {
  const current = new Set(selected.value);
  if (checked) current.add(id);
  else current.delete(id);
  selected.value = current;
}

async function disable() {
  if (busy.value || !count.value) return;
  if (!confirm.value) {
    confirm.value = { ids: [...selected.value], key: crypto.randomUUID() };
    await nextTick();
    confirmButton.value?.focus();
    return;
  }
  busy.value = true;
  failure.value = '';
  notice.value = '';
  try {
    const result = await api<{ disabled: number; skipped: number }>(path + '/disable', {
      ...payload('POST', { codeIds: confirm.value.ids }), headers: { 'Idempotency-Key': confirm.value.key },
    });
    notice.value = '已停用 ' + result.disabled + ' 个，跳过 ' + result.skipped + ' 个。';
    selected.value = new Set();
    confirm.value = undefined;
    refresh();
    emit('updated');
    await nextTick();
  } catch (cause) {
    failure.value = errorMessage(cause);
  } finally {
    busy.value = false;
    if (!confirm.value) await nextTick(() => focusFilter.value?.focus());
  }
}

function cancel() {
  if (!confirm.value) emit('close');
  else {
    confirm.value = undefined;
    failure.value = '';
    void nextTick(() => focusFilter.value?.focus());
  }
}
</script>

<template>
  <Modal :title="name + ' · 兑换码'" :busy="busy" drawer @close="cancel">
    <Feedback :error="failure" :notice="notice" />
    <p v-if="confirm" class="feedback warning" role="status">确认停用所选的 {{ count }} 个兑换码？系统会跳过已经核销、停用或过期的码。</p>
    <template v-else>
      <form class="stack-form picker-filter-form" @submit.prevent="filter">
        <div class="form-grid">
          <label>状态<select ref="focusFilter" v-model="status" aria-label="状态" data-initial-focus>
            <option value="">全部状态</option><option v-for="(label, key) in statusLabels" :key="key" :value="key">{{ label }}</option>
          </select></label>
          <label>核销日期<input v-model="date" type="date"></label>
        </div>
        <div class="picker-search-row">
          <label class="picker-search-label">核销账号<input v-model="accountId" type="search" maxlength="1024" placeholder="输入账号 ID"></label>
          <button type="submit"><Search :size="15" aria-hidden="true" />查询</button>
        </div>
      </form>
      <RecordTable label="兑换码列表" :loading="loading">
        <table>
          <thead><tr><th scope="col">选择</th><th scope="col">兑换码</th><th scope="col">状态</th><th scope="col">核销记录</th></tr></thead>
          <tbody>
            <tr v-for="item in items" :key="item.id" :class="{ selected: selected.has(item.id) }">
              <td><input type="checkbox" :aria-label="'选择 ' + item.masked" :checked="selected.has(item.id)"
                :disabled="item.status !== 'available'" @change="choose(item.id, ($event.target as HTMLInputElement).checked)"></td>
              <td class="mono">{{ item.masked }}</td>
              <td>
                <span class="badge state-dot" :class="item.status === 'available' ? 'green' : item.status === 'disabled' ? 'red' : item.status === 'expired' ? 'amber' : 'gray'">
                  {{ statusLabels[item.status] }}
                </span>
              </td>
              <td v-if="item.accountId"><span class="mono">{{ item.accountId }}</span><small>{{ dateLabel(item.redeemedAt) }}</small><small class="mono">{{ item.entryId }}</small></td><td v-else>—</td>
            </tr>
          </tbody>
        </table>
        <template #footer>
          <ListState :loading="loading" :error="error" :empty="!items.length" empty-text="没有匹配的兑换码" @retry="refresh" />
          <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="loading" @previous="previous" @next="next" />
        </template>
      </RecordTable>
    </template>
    <template #footer>
      <div class="picker-actions">
        <span class="muted" aria-live="polite">已选 {{ count }} 个</span>
        <div class="form-actions">
          <button type="button" :disabled="busy" @click="cancel">{{ confirm ? '返回选择' : '取消' }}</button>
          <button ref="confirmButton" type="button" :class="confirm ? 'danger' : 'primary'" :disabled="busy || !count" @click="disable">
            <Check v-if="confirm" :size="15" aria-hidden="true" />
            <Ban v-else :size="15" aria-hidden="true" />
            {{ confirm ? '确认停用' : '停用所选' }}
          </button>
        </div>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.picker-filter-form { margin-bottom: 14px; }
.picker-search-row { display: flex; align-items: end; gap: 8px; }
.picker-search-label { flex: 1; }
</style>
