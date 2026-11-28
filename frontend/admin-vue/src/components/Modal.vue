<script setup lang="ts">
import { onMounted, ref, useId } from 'vue';
import { X } from 'lucide-vue-next';
defineProps<{ title: string; busy?: boolean; drawer?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const id = useId();
const dialog = ref<HTMLDialogElement>();
onMounted(() => dialog.value?.showModal());
</script>

<template>
  <dialog ref="dialog" :class="{ 'editor-drawer': drawer }" :aria-labelledby="id" @cancel.prevent="!busy && emit('close')">
    <header class="panel-header"><h2 :id="id">{{ title }}</h2>
      <button class="icon-button" type="button" aria-label="关闭" title="关闭" :disabled="busy" @click="emit('close')"><X :size="19" /></button>
    </header>
    <div class="panel-body"><slot /></div>
  </dialog>
</template>
