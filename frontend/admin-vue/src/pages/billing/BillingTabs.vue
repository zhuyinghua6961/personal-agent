<script setup lang="ts">
import { ReceiptText, RefreshCw } from 'lucide-vue-next';

defineProps<{ current: 'prices' | 'reconciliation' }>();
</script>

<template>
  <nav class="billing-tabs" aria-label="计费页面">
    <RouterLink to="/billing" :aria-current="current === 'prices' ? 'page' : undefined">
      <RefreshCw :size="14" aria-hidden="true" />价格同步
    </RouterLink>
    <RouterLink to="/billing-reconciliation" :aria-current="current === 'reconciliation' ? 'page' : undefined">
      <ReceiptText :size="14" aria-hidden="true" />计费对账
    </RouterLink>
  </nav>
</template>

<style scoped>
.billing-tabs {
  display: inline-flex;
  gap: 3px;
  padding: 3px;
  margin-bottom: 18px;
  border: 1px solid var(--border);
  border-radius: var(--control-radius);
  background: var(--surface-subtle);
}
.billing-tabs a {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 5px 12px;
  border-radius: var(--radius-xs);
  text-decoration: none;
  font-size: 13px;
  font-weight: 500;
  color: var(--secondary);
  transition: background-color 140ms var(--ease-out), color 140ms var(--ease-out);
}
.billing-tabs a:hover { color: var(--text); }
.billing-tabs a[aria-current="page"] {
  background: var(--surface);
  color: var(--text);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}
</style>
