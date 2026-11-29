<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { X } from 'lucide-vue-next';
defineProps<{ title: string; busy?: boolean; drawer?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const id = useId();
const dialog = ref<HTMLDialogElement>();
onMounted(() => {
  dialog.value?.showModal();
  const firstField = dialog.value?.querySelector<HTMLElement>('[data-initial-focus]');
  if (firstField) firstField.focus();
  else if (dialog.value?.classList.contains('editor-drawer')) {
    dialog.value.querySelector<HTMLElement>('.panel-body :is(input,textarea,select):enabled:not([readonly])')?.focus();
  }
});
onBeforeUnmount(() => dialog.value?.close());
</script>

<template>
  <dialog ref="dialog" :class="{ 'editor-drawer': drawer }" :aria-labelledby="id" @cancel.prevent="!busy && emit('close')">
    <header class="panel-header"><h2 :id="id">{{ title }}</h2>
      <button class="icon-button" type="button" aria-label="关闭" title="关闭" :disabled="busy" @click="emit('close')"><X :size="19" /></button>
    </header>
    <div class="panel-body"><slot /></div>
    <footer v-if="$slots.footer" class="panel-footer"><slot name="footer" /></footer>
  </dialog>
</template>
