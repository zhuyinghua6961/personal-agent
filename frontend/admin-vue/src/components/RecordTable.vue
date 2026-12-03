<script setup lang="ts">
defineProps<{ label: string; loading?: boolean; stickyActions?: boolean }>();
</script>

<template>
  <div class="surface record-table" :aria-busy="loading || undefined">
    <div class="table-scroll" :class="{ 'sticky-actions': stickyActions }" tabindex="0" role="region" :aria-label="label">
      <slot />
    </div>
    <slot name="footer" />
  </div>
</template>
