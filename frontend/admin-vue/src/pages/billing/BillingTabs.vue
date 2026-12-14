<script setup lang="ts">
defineProps<{ current: 'prices' | 'reconciliation' }>();
</script>

<template>
  <nav class="billing-tabs" aria-label="计费页面">
    <RouterLink to="/billing" :aria-current="current === 'prices' ? 'page' : undefined">价格同步</RouterLink>
    <RouterLink to="/billing-reconciliation" :aria-current="current === 'reconciliation' ? 'page' : undefined">计费对账</RouterLink>
  </nav>
</template>

<style scoped>
.billing-tabs { display: flex; gap: 1.4rem; border-bottom: 1px solid var(--line, #dce0ec); margin-bottom: 1.25rem; }
.billing-tabs a { text-decoration: none; color: var(--muted, #555f76); padding: .6rem .15rem; border-bottom: 2px solid transparent; }
.billing-tabs a[aria-current=page] { color: var(--accent, #414b93); border-color: currentColor; font-weight: 700; }
</style>
