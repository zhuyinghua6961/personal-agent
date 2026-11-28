<script setup lang="ts">
import { ChevronLeft, ChevronRight } from 'lucide-vue-next';
defineProps<{ number: number; hasPrevious: boolean; hasNext: boolean; loading: boolean }>();
defineEmits<{ previous: []; next: [] }>();
</script>

<template>
  <nav class="pager" aria-label="分页">
    <button class="icon-button" aria-label="上一页" title="上一页" :disabled="!hasPrevious || loading" @click="$emit('previous')"><ChevronLeft :size="16" /></button>
    <span aria-current="page" :aria-label="`第 ${number} 页`">{{ number }}</span>
    <button class="icon-button" aria-label="下一页" title="下一页" :disabled="!hasNext || loading" @click="$emit('next')"><ChevronRight :size="16" /></button>
  </nav>
</template>
