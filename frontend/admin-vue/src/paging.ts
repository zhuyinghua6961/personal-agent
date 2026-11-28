import { computed, ref, shallowRef, watch } from 'vue';
import { errorMessage, type Page } from './api';
import { api } from './session';

export function usePage<T>(path: string, limit = 20) {
  const filters = ref('');
  const history = ref<string[]>([]);
  const revision = ref(0);
  const page = shallowRef<Page<T> | null>(null);
  const loading = ref(true);
  const error = ref('');

  watch([filters, history, revision], async (_, __, onCleanup) => {
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    const params = new URLSearchParams(filters.value);
    const cursor = history.value.at(-1);
    if (cursor) params.set('cursor', cursor);
    params.set('limit', String(limit));
    loading.value = true;
    error.value = '';
    page.value = null;
    try {
      const result = await api<Page<T>>(`${path}?${params}`, { signal: controller.signal });
      if (!controller.signal.aborted) page.value = result;
    } catch (failure) {
      if (!controller.signal.aborted) error.value = errorMessage(failure);
    } finally {
      if (!controller.signal.aborted) loading.value = false;
    }
  }, { immediate: true });

  return {
    items: computed(() => page.value?.items ?? []),
    number: computed(() => history.value.length + 1),
    hasPrevious: computed(() => history.value.length > 0),
    hasNext: computed(() => Boolean(page.value?.nextCursor)),
    loading, error,
    previous() { if (!loading.value) history.value = history.value.slice(0, -1); },
    next() {
      const cursor = page.value?.nextCursor;
      if (!loading.value && cursor) history.value = [...history.value, cursor];
    },
    refresh() { revision.value++; },
    reset(nextFilters = filters.value) {
      filters.value = nextFilters;
      history.value = [];
    },
  };
}
