<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { Download, Plus, Search } from 'lucide-vue-next';
import { dateLabel, errorMessage, payload } from '../api';
import { api, account } from '../session';
import { usePage } from '../paging';
import FilterToolbar from '../components/FilterToolbar.vue';
import Modal from '../components/Modal.vue';
import PageHeading from '../components/PageHeading.vue';
import Feedback from '../components/Feedback.vue';
import RecordTable from '../components/RecordTable.vue';
import ListState from '../components/ListState.vue';
import Pager from '../components/Pager.vue';
import RedemptionCodePicker from './billing/RedemptionCodePicker.vue';

type Batch = {
  id: string; name: string; amount: string; quantity: number; available: number;
  redeemed: number; disabled: number; expired: number; redeemUntil: string | null; grantValidDays: number | null;
};
const path = '/v1/admin/billing/redemption-batches';
const enabled = computed(() => account.value?.billing?.redemption === true);
const { items, loading, error, number, hasPrevious, hasNext, previous, next, refresh, reset } = usePage<Batch>(path);
const search = ref('');
const creating = ref(false);
const batch = ref<Batch>();
const name = ref('');
const amount = ref('');
const quantity = ref(1);
const deadline = ref('');
const days = ref<number | ''>('');
const busy = ref(false);
const failure = ref('');
const notice = ref('');
let submission: { input: string; key: string } | undefined;
let trigger: HTMLElement | null = null;
let focusBatchId: string | undefined;
watch(loading, async (pending) => {
  if (!pending && focusBatchId && !batch.value) {
    await nextTick();
    document.getElementById('redemption-batch-' + focusBatchId)?.focus();
    focusBatchId = undefined;
  }
});

function filter() {
  reset(new URLSearchParams({ q: search.value.trim() }).toString());
}

function openCreator(event: MouseEvent) {
  trigger = event.currentTarget as HTMLElement;
  name.value = '';
  amount.value = '';
  quantity.value = 1;
  deadline.value = '';
  days.value = '';
  failure.value = '';
  submission = undefined;
  creating.value = true;
}

function close() {
  const closingBatch = batch.value?.id;
  creating.value = false;
  batch.value = undefined;
  void nextTick(() => {
    if (trigger?.isConnected) trigger.focus();
    else if (closingBatch) {
      const latest = document.getElementById('redemption-batch-' + closingBatch);
      if (latest) latest.focus();
      else if (loading.value) focusBatchId = closingBatch;
    }
  });
}

function download(csv: string, id: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'redemption-' + id + '.csv';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function create() {
  if (busy.value) return;
  busy.value = true;
  failure.value = '';
  notice.value = '';
  try {
    const input = { name: name.value.trim(), amount: amount.value, quantity: quantity.value,
      ...(deadline.value && { redeemUntil: new Date(deadline.value).toISOString() }),
      ...(days.value !== '' && { grantValidDays: days.value }),
    };
    const serialized = JSON.stringify(input);
    if (submission?.input !== serialized) submission = { input: serialized, key: crypto.randomUUID() };
    const created = await api<{ id: string; csv?: string }>(path, {
      ...payload('POST', input), headers: { 'Idempotency-Key': submission.key },
    });
    if (created.csv) download(created.csv, created.id);
    notice.value = created.csv ? '兑换码已创建，CSV 已开始下载。' : '此批次已创建。若未保存 CSV，可停用未核销的码后重新生成。';
    close();
    refresh();
  } catch (cause) {
    failure.value = errorMessage(cause);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section>
    <PageHeading title="兑换码">
      <button v-if="enabled" type="button" class="primary" @click="openCreator"><Plus :size="16" aria-hidden="true" />新建批次</button>
    </PageHeading>
    <p v-if="!enabled" class="muted">当前部署未启用兑换码。</p>
    <template v-else>
      <Feedback :notice="notice" />
      <FilterToolbar>
        <form class="filters" @submit.prevent="filter">
          <div class="search-field">
            <Search :size="16" aria-hidden="true" />
            <input v-model="search" type="search" aria-label="搜索批次" placeholder="搜索批次名称" maxlength="100">
          </div>
          <button type="submit"><Search :size="15" aria-hidden="true" />查询</button>
        </form>
      </FilterToolbar>
      <RecordTable label="兑换码批次" :loading="loading">
        <table>
          <thead><tr><th scope="col">批次</th><th scope="col">单码额度</th><th scope="col">可用 / 总数</th><th scope="col">已核销</th>
            <th scope="col">已停用 / 过期</th><th scope="col">兑换截止</th><th scope="col">到账有效期</th></tr></thead>
          <tbody>
            <tr v-for="item in items" :key="item.id">
              <td><button :id="'redemption-batch-' + item.id" class="text-button row-title link" type="button"
                @click="trigger = $event.currentTarget as HTMLElement; batch = item">{{ item.name }}</button></td>
              <td class="mono">{{ item.amount }}</td>
              <td class="mono">{{ item.available }} / {{ item.quantity }}</td>
              <td class="mono">{{ item.redeemed }}</td>
              <td class="mono">{{ item.disabled }} / {{ item.expired }}</td>
              <td class="date-cell">{{ dateLabel(item.redeemUntil) }}</td>
              <td>{{ item.grantValidDays ? item.grantValidDays + ' 天' : '长期有效' }}</td>
            </tr>
          </tbody>
        </table>
        <template #footer>
          <ListState :loading="loading" :error="error" :empty="!items.length" empty-text="没有匹配的批次" @retry="refresh" />
          <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="loading" @previous="previous" @next="next" />
        </template>
      </RecordTable>
      <Modal v-if="creating" title="新建兑换码批次" :busy="busy" @close="close">
        <form id="create-redemption-batch" class="stack-form" @submit.prevent="create">
          <label>批次名称<input v-model="name" required maxlength="100" data-initial-focus :disabled="busy"></label>
          <div class="form-grid">
            <label>单码额度<input v-model="amount" inputmode="decimal" pattern="[0-9]+(\.[0-9]{1,6})?" maxlength="17" required :disabled="busy"></label>
            <label>数量<input v-model.number="quantity" type="number" min="1" max="500" required :disabled="busy"></label>
          </div>
          <label>兑换截止（选填）<input v-model="deadline" type="datetime-local" :disabled="busy"></label>
          <label>到账有效天数（选填）<input v-model.number="days" type="number" min="1" max="3650" :disabled="busy"></label>
          <p class="muted">CSV 仅在生成成功时提供，请保存下载文件。</p>
          <Feedback :error="failure" />
        </form>
        <template #footer>
          <button type="button" :disabled="busy" @click="close">取消</button>
          <button type="submit" class="primary" form="create-redemption-batch" :disabled="busy">
            <Download :size="15" aria-hidden="true" />{{ busy ? '正在生成…' : '生成并下载' }}
          </button>
        </template>
      </Modal>
      <RedemptionCodePicker v-if="batch" :key="batch.id" :batch-id="batch.id" :name="batch.name" @close="close" @updated="refresh" />
    </template>
  </section>
</template>
