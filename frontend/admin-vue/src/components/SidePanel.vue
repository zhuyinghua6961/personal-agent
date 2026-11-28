<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { X } from 'lucide-vue-next';
defineProps<{ title: string }>();
const emit = defineEmits<{ close: [] }>();
const heading = useId();
const drawer = matchMedia('(max-width: 1030px)');
const isDrawer = ref(drawer.matches);
const panel = ref<HTMLElement>();
const closeButton = ref<HTMLButtonElement>();
const previousFocus = document.activeElement;
function resize() {
  isDrawer.value = drawer.matches;
  if (isDrawer.value && !panel.value?.contains(document.activeElement)) closeButton.value?.focus({ preventScroll: true });
}
function handleKey(event: KeyboardEvent) {
  if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    emit('close');
    return;
  }
  if (event.key !== 'Tab' || !isDrawer.value || !panel.value) return;
  const controls = panel.value.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)');
  const first = controls[0];
  const last = controls[controls.length - 1];
  const active = document.activeElement;
  if (!panel.value.contains(active) || active === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}
onMounted(() => {
  if (!document.querySelector('dialog[open]')) closeButton.value?.focus({ preventScroll: true });
  drawer.addEventListener('change', resize);
  window.addEventListener('keydown', handleKey);
});
onBeforeUnmount(() => {
  drawer.removeEventListener('change', resize);
  window.removeEventListener('keydown', handleKey);
  if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
});
</script>

<template>
  <div v-if="isDrawer" class="drawer-backdrop" aria-hidden="true" @click="emit('close')" />
  <aside ref="panel" class="side-panel surface" :role="isDrawer ? 'dialog' : undefined" :aria-modal="isDrawer || undefined" :aria-labelledby="heading">
    <header class="panel-header"><h2 :id="heading">{{ title }}</h2>
      <button ref="closeButton" class="icon-button" type="button" aria-label="关闭详情" title="关闭详情" @click="emit('close')"><X :size="18" /></button>
    </header>
    <div class="panel-body"><slot /></div>
    <footer v-if="$slots.footer" class="panel-footer"><slot name="footer" /></footer>
  </aside>
</template>
