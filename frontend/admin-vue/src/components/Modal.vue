<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { X } from 'lucide-vue-next';
import { bindDialogLightDismiss } from '../../../dialog';

const props = defineProps<{ title: string; busy?: boolean; drawer?: boolean }>();
const emit = defineEmits<{ close: [] }>();
const id = useId();
const dialog = ref<HTMLDialogElement>();
const previousFocus = typeof document !== 'undefined' ? document.activeElement : null;
let unbindLightDismiss: (() => void) | undefined;

watch(
  () => props.busy,
  (isBusy) => {
    if (dialog.value) {
      dialog.value.setAttribute('closedby', isBusy ? 'none' : 'any');
    }
  },
);

onMounted(() => {
  const el = dialog.value;
  if (!el) return;
  unbindLightDismiss = bindDialogLightDismiss(el, () => emit('close'), () => !props.busy);
  el.showModal();
  const firstField = el.querySelector<HTMLElement>('[data-initial-focus]');
  if (firstField) firstField.focus();
  else if (el.classList.contains('editor-drawer')) {
    el.querySelector<HTMLElement>('.panel-body :is(input,textarea,select):enabled:not([readonly])')?.focus();
  }
});

onBeforeUnmount(() => {
  unbindLightDismiss?.();
  dialog.value?.close();
  if (previousFocus instanceof HTMLElement && previousFocus.isConnected && !document.querySelector('dialog[open]')) {
    previousFocus.focus({ preventScroll: true });
  }
});
</script>

<template>
  <dialog ref="dialog" :class="{ 'editor-drawer': drawer }" :aria-labelledby="id" @cancel.prevent="!busy && emit('close')">
    <header class="panel-header">
      <h2 :id="id">{{ title }}</h2>
      <button class="icon-button" type="button" aria-label="关闭" title="关闭" :disabled="busy" @click="emit('close')">
        <X :size="18" aria-hidden="true" />
      </button>
    </header>
    <div class="panel-body"><slot /></div>
    <footer v-if="$slots.footer" class="panel-footer"><slot name="footer" /></footer>
  </dialog>
</template>
