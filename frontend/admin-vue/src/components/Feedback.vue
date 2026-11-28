<script setup lang="ts">
import { CircleAlert, CircleCheck } from 'lucide-vue-next';
defineProps<{ error?: string; notice?: string }>();
</script>

<template>
  <p v-if="error" class="feedback error" role="alert"><CircleAlert :size="17" /><span>{{ error }}</span></p>
  <p v-else-if="notice" class="feedback success" role="status"><CircleCheck :size="17" /><span>{{ notice }}</span></p>
</template>
