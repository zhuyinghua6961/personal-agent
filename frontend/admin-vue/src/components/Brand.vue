<script setup lang="ts">
import { Command, Terminal } from 'lucide-vue-next';
defineProps<{ login?: boolean }>();
</script>

<template>
  <div class="brand">
    <span class="brand-mark"><Terminal v-if="login" :size="25" /><Command v-else :size="21" /></span>
    <strong>Personal Agent</strong>
  </div>
</template>
