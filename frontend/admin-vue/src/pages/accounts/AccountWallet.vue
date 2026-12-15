<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { ArrowLeft, Check, ChevronDown, Coins, RefreshCw, Wallet as WalletIcon } from 'lucide-vue-next';
import { ApiError, dateLabel, errorMessage, payload, type Page } from '../../api';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';

const props = defineProps<{ id: string }>();
const emit = defineEmits<{ busy: [value: boolean] }>();
type Wallet = { currency: string; available: string; reserved: string; expiring: string; revision: number };
type Entry = { id: string; kind: 'grant' | 'deduction' | 'redemption' | 'expiration' | 'charge' | 'reversal'; amount: string; createdAt: string };
const labels = { grant: '额度发放', deduction: '额度扣回', redemption: '兑换到账', expiration: '额度到期', charge: '模型消耗', reversal: '账单冲正' };
const path = '/v1/admin/billing/wallets/' + encodeURIComponent(props.id);
const wallet = ref<Wallet>();
const ledger = ref<Page<Entry>>();
const controller = new AbortController();
const type = ref<'grant' | 'deduction'>('grant');
const amount = ref('');
const reason = ref('');
const expires = ref('');
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
const confirmation = ref<{ key: string; revision: number }>();
const amountValid = computed(() => /^(0|[1-9][0-9]{0,9})(\.[0-9]{1,6})?$/.test(amount.value) && /[1-9]/.test(amount.value));
function micros(value: string) {
  const [whole, decimal = ''] = value.split('.');
  return BigInt(whole) * 1000000n + BigInt(decimal.padEnd(6, '0'));
}
const estimate = computed(() => {
  if (!wallet.value || !amountValid.value) return undefined;
  const next = micros(wallet.value.available) + (type.value === 'grant' ? 1n : -1n) * micros(amount.value);
  if (next < 0n || next > 1000000000000000n) return undefined;
  return (next / 1000000n).toString() + '.' + (next % 1000000n).toString().padStart(6, '0');
});
const canPreview = computed(() => estimate.value !== undefined && !!reason.value.trim());

async function load(cursor?: string) {
  loading.value = true;
  error.value = '';
  const signal = controller.signal;
  try {
    const [total, entries] = await Promise.all([
      api<Wallet>(path, { signal }),
      api<Page<Entry>>(path + '/ledger' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), { signal }),
    ]);
    wallet.value = total;
    ledger.value = cursor && ledger.value ? { ...entries, items: [...ledger.value.items, ...entries.items] } : entries;
  } catch (failure) {
    if (!signal.aborted) error.value = errorMessage(failure);
  } finally {
    loading.value = false;
  }
}

async function submit() {
  if (!wallet.value || !canPreview.value || saving.value) return;
  if (!confirmation.value) {
    confirmation.value = { key: crypto.randomUUID(), revision: wallet.value.revision };
    return;
  }
  saving.value = true;
  emit('busy', true);
  error.value = '';
  notice.value = '';
  try {
    const form = payload('POST', { type: type.value, amount: amount.value, reason: reason.value.trim(),
      expectedRevision: confirmation.value.revision, ...(type.value === 'grant' && expires.value ? { expiresAt: new Date(expires.value).toISOString() } : {}),
    });
    await api(path + '/adjustments', { ...form, signal: controller.signal, headers: { 'Idempotency-Key': confirmation.value.key } });
    confirmation.value = undefined;
    amount.value = '';
    reason.value = '';
    expires.value = '';
    notice.value = '钱包已更新。';
    await load();
  } catch (failure) {
    if (controller.signal.aborted) return;
    if (failure instanceof ApiError && failure.code === 'REVISION_CONFLICT') {
      confirmation.value = undefined;
      await load();
    }
    error.value ||= errorMessage(failure);
  } finally {
    saving.value = false;
    emit('busy', false);
  }
}

onMounted(() => void load());
onUnmounted(() => controller.abort());
</script>

<template>
  <section class="separated account-wallet" aria-label="计费钱包">
    <h3 class="wallet-heading"><WalletIcon :size="15" aria-hidden="true" />计费钱包</h3>
    <Feedback :error="error" :notice="notice" />
    <p v-if="loading" class="muted" role="status">正在读取钱包…</p>
    <template v-if="wallet">
      <div class="wallet-summary-grid">
        <div class="wallet-stat">
          <span>可用额度</span>
          <strong class="mono">{{ wallet.currency }} {{ wallet.available }}</strong>
        </div>
        <div class="wallet-stat">
          <span>预留额度</span>
          <strong class="mono">{{ wallet.currency }} {{ wallet.reserved }}</strong>
        </div>
        <div class="wallet-stat">
          <span>7 天内到期</span>
          <strong class="mono">{{ wallet.currency }} {{ wallet.expiring }}</strong>
        </div>
      </div>
      <form class="stack-form" @submit.prevent="submit">
        <div class="form-grid">
          <label>调账类型<select v-model="type" :disabled="saving || !!confirmation"><option value="grant">发放额度</option><option value="deduction">扣回额度</option></select></label>
          <label>金额<input v-model="amount" inputmode="decimal" maxlength="17" required :disabled="saving || !!confirmation"></label>
        </div>
        <label v-if="type === 'grant'">到期时间（选填）<input v-model="expires" type="datetime-local" :disabled="saving || !!confirmation"></label>
        <label>调账原因<textarea v-model="reason" maxlength="500" required rows="2" :disabled="saving || !!confirmation" /></label>
        <p v-if="confirmation" class="feedback warning">确认将可用额度从 {{ wallet.currency }} {{ wallet.available }} 调整为 {{ wallet.currency }} {{ estimate }}？</p>
        <div class="form-actions">
          <button v-if="confirmation" type="button" :disabled="saving" @click="confirmation = undefined"><ArrowLeft :size="14" aria-hidden="true" />返回编辑</button>
          <button class="primary" :disabled="saving || loading || !canPreview">
            <Check v-if="confirmation" :size="15" aria-hidden="true" />
            <Coins v-else :size="15" aria-hidden="true" />
            {{ confirmation ? '确认调账' : '预览调账' }}
          </button>
        </div>
      </form>
      <h3 class="ledger-heading">余额流水</h3>
      <ul v-if="ledger?.items.length" class="ledger-list">
        <li v-for="entry in ledger.items" :key="entry.id">
          <span class="badge" :class="entry.kind === 'grant' || entry.kind === 'redemption' || entry.kind === 'reversal' ? 'green' : entry.kind === 'deduction' ? 'red' : entry.kind === 'expiration' ? 'amber' : 'gray'">
            {{ labels[entry.kind] }}
          </span>
          <span class="mono ledger-amount">{{ wallet.currency }} {{ entry.amount }}</span>
          <small class="muted date-cell">{{ dateLabel(entry.createdAt) }}</small>
        </li>
      </ul>
      <p v-else-if="ledger" class="muted">暂无流水。</p>
      <button v-if="ledger?.nextCursor" type="button" class="compact" :disabled="loading || saving || !!confirmation"
        @click="load(ledger.nextCursor ?? undefined)"><ChevronDown :size="14" aria-hidden="true" />更多流水</button>
    </template>
    <button v-else-if="!loading" type="button" @click="load()"><RefreshCw :size="14" aria-hidden="true" />重试</button>
  </section>
</template>

<style scoped>
.account-wallet { display: grid; gap: 12px; }
.wallet-heading { display: inline-flex; align-items: center; gap: 6px; margin: 0; }
.wallet-summary-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; }
.wallet-stat {
  display: grid;
  gap: 3px;
  padding: 10px 12px;
  border-radius: var(--control-radius);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
}
.wallet-stat span { font-size: 11.5px; color: var(--secondary); }
.wallet-stat strong { font-size: 14px; font-weight: 600; }
.ledger-heading { margin: 4px 0 0; }
.ledger-list { list-style: none; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: var(--control-radius); overflow: hidden; }
.ledger-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  font-size: 12.5px;
}
.ledger-list li + li { border-top: 1px solid var(--divider); }
.ledger-amount { font-weight: 550; margin-inline-end: auto; }
</style>
