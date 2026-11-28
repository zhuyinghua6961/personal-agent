<script setup lang="ts">
import { Inbox, LoaderCircle, RefreshCw } from 'lucide-vue-next';
import Feedback from './Feedback.vue';
defineProps<{ loading: boolean; error: string; empty: boolean; emptyText: string }>();
defineEmits<{ retry: [] }>();
</script>

<template>
  <div v-if="error" class="list-state">
    <Feedback :error="error" />
    <button type="button" @click="$emit('retry')"><RefreshCw :size="15" />重试</button>
  </div>
  <p v-else-if="loading" class="list-state" role="status"><LoaderCircle class="spin" :size="18" />正在加载…</p>
  <p v-else-if="empty" class="list-state" role="status"><Inbox :size="21" />{{ emptyText }}</p>
</template>
