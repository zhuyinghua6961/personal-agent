<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue';
import { ChevronDown, SlidersHorizontal } from 'lucide-vue-next';

defineProps<{ collapsible?: boolean }>();
const toolbar = ref<HTMLElement>();
const open = ref(false);
const panelId = useId();
let scrollArea: HTMLElement | null | undefined;
let observer: ResizeObserver | undefined;

onMounted(() => {
  const element = toolbar.value;
  scrollArea = element?.closest<HTMLElement>('.content');
  if (!element || !scrollArea) return;
  // Keep the sticky bar clear of controls brought into view by keyboard focus.
  observer = new ResizeObserver(() => {
    scrollArea?.style.setProperty('--filter-toolbar-height', element.offsetHeight + 'px');
  });
  observer.observe(element);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  scrollArea?.style.removeProperty('--filter-toolbar-height');
});
</script>

<template>
  <div ref="toolbar" class="filter-toolbar" :class="{ 'can-collapse': collapsible, 'filters-open': open }">
    <button v-if="collapsible" class="filter-toggle" type="button"
      :aria-controls="panelId" :aria-expanded="open" @click="open = !open">
      <SlidersHorizontal :size="16" aria-hidden="true" /> 查询条件
      <ChevronDown :size="16" aria-hidden="true" />
    </button>
    <div :id="panelId" class="filter-fields"><slot /></div>
  </div>
</template>
