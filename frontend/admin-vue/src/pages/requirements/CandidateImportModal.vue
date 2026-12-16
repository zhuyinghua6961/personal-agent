<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { AlertTriangle, Check, LoaderCircle, RefreshCw, Search } from 'lucide-vue-next';
import { errorMessage, payload } from '../../api';
import { usePage } from '../../paging';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';
import ListState from '../../components/ListState.vue';
import Modal from '../../components/Modal.vue';
import Pager from '../../components/Pager.vue';
import {
  candidatesPath,
  importPath,
  MAX_IMPORT_SELECTION,
  MAX_TITLE_LENGTH,
  type Requirement,
  type RequirementImportResult,
} from './contracts';

const emit = defineEmits<{
  close: [];
  imported: [summary: { importedCount: number; requestedCount: number }];
  refreshList: [];
}>();

const search = ref('');
const activeQuery = ref('');
const selected = shallowRef(new Map<string, string>());
const busy = ref(false);
const importError = ref('');
const importWarning = ref('');

const { items, loading, error: listError, number, hasPrevious, hasNext, previous, next, refresh, reset } =
  usePage<Requirement>(candidatesPath, 20);

const selectedCount = computed(() => selected.value.size);
const pageSelectedCount = computed(() => items.value.filter((item) => selected.value.has(item.id)).length);
const offPageSelectedCount = computed(() => selectedCount.value - pageSelectedCount.value);
const allPageSelected = computed(() => items.value.length > 0 && pageSelectedCount.value === items.value.length);
const somePageSelected = computed(
  () => pageSelectedCount.value > 0 && pageSelectedCount.value < items.value.length,
);
const emptyText = computed(() => (activeQuery.value ? '没有匹配的路线图候选' : '所有路线图候选都已加入需求池'));

function applySearch() {
  if (busy.value) return;
  const trimmed = search.value.trim();
  activeQuery.value = trimmed;
  importWarning.value = '';
  reset(trimmed ? new URLSearchParams({ q: trimmed }).toString() : '');
}

function toggleOne(item: Requirement, checked: boolean) {
  if (busy.value) return;
  const nextSelection = new Map(selected.value);
  if (checked) {
    if (nextSelection.size >= MAX_IMPORT_SELECTION) return;
    nextSelection.set(item.id, item.title);
  } else {
    nextSelection.delete(item.id);
  }
  selected.value = nextSelection;
}

function togglePage(checked: boolean) {
  if (busy.value) return;
  const nextSelection = new Map(selected.value);
  for (const item of items.value) {
    if (checked) {
      if (!nextSelection.has(item.id) && nextSelection.size < MAX_IMPORT_SELECTION) {
        nextSelection.set(item.id, item.title);
      }
    } else {
      nextSelection.delete(item.id);
    }
  }
  selected.value = nextSelection;
}

function clearSelection() {
  if (busy.value) return;
  selected.value = new Map();
}

async function confirmImport() {
  if (busy.value || selectedCount.value === 0) return;
  const candidateIds = [...selected.value.keys()];
  busy.value = true;
  importError.value = '';
  importWarning.value = '';
  try {
    const result = await api<RequirementImportResult>(importPath, payload('POST', { candidateIds }));
    if (result.importedCount === 0) {
      selected.value = new Map();
      importWarning.value = '所选候选均已被其他管理员先一步加入，已为你刷新候选列表与待处理列表。';
      refresh();
      emit('refreshList');
      return;
    }
    emit('imported', { importedCount: result.importedCount, requestedCount: candidateIds.length });
  } catch (failure) {
    importError.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal title="从路线图添加" class="candidate-picker" :busy="busy" @close="emit('close')">
    <Feedback :error="importError" />
    <p v-if="importWarning" class="feedback warning" role="status">
      <AlertTriangle :size="17" aria-hidden="true" />
      <span>{{ importWarning }}</span>
    </p>

    <form class="picker-search-bar" autocomplete="off" @submit.prevent="applySearch">
      <div class="search-field">
        <Search :size="16" aria-hidden="true" />
        <input
          v-model="search"
          type="search"
          :maxlength="MAX_TITLE_LENGTH"
          placeholder="按标题搜索路线图候选"
          aria-label="按标题搜索路线图候选"
          data-initial-focus
          :disabled="busy"
          @search="!search.trim() && activeQuery && applySearch()"
        />
      </div>
      <button type="submit" :disabled="busy">查询</button>
      <button
        type="button"
        class="icon-button bordered"
        aria-label="刷新候选列表"
        title="刷新候选列表"
        :disabled="busy || loading"
        @click="refresh"
      >
        <RefreshCw :size="15" :class="{ spin: loading }" aria-hidden="true" />
      </button>
    </form>

    <div v-if="items.length" class="picker-selection-bar">
      <label class="picker-select-all">
        <input
          type="checkbox"
          :checked="allPageSelected"
          :indeterminate.prop="somePageSelected"
          :disabled="busy || (!allPageSelected && selectedCount >= MAX_IMPORT_SELECTION)"
          @change="togglePage(($event.target as HTMLInputElement).checked)"
        />
        全选本页（{{ items.length }} 项）
      </label>
      <span v-if="selectedCount >= MAX_IMPORT_SELECTION" class="limit-warning">
        已达单次导入上限（{{ MAX_IMPORT_SELECTION }} 项）
      </span>
      <span v-else-if="offPageSelectedCount > 0" class="muted">
        含其他搜索/分页已保留 {{ offPageSelectedCount }} 项
      </span>
      <span v-else class="muted">单次最多选择 {{ MAX_IMPORT_SELECTION }} 项</span>
    </div>

    <fieldset v-if="items.length" class="catalog-options candidate-options" :disabled="busy">
      <legend class="visually-hidden">路线图候选列表</legend>
      <label v-for="item in items" :key="item.id" class="catalog-option candidate-option">
        <input
          type="checkbox"
          :checked="selected.has(item.id)"
          :disabled="!selected.has(item.id) && selectedCount >= MAX_IMPORT_SELECTION"
          :aria-label="'选择 ' + item.title"
          @change="toggleOne(item, ($event.target as HTMLInputElement).checked)"
        />
        <span>
          <strong>{{ item.title }}</strong>
          <small v-if="item.description">{{ item.description }}</small>
        </span>
      </label>
    </fieldset>

    <ListState
      :loading="loading"
      :error="listError"
      :empty="!items.length"
      :empty-text="emptyText"
      @retry="refresh"
    />

    <div v-if="items.length || hasPrevious" class="picker-pager">
      <Pager
        :number="number"
        :has-previous="hasPrevious"
        :has-next="hasNext"
        :loading="loading || busy"
        @previous="previous"
        @next="next"
      />
    </div>

    <template #footer>
      <div class="picker-actions">
        <div class="picker-count-wrap">
          <span class="muted" aria-live="polite">
            已选 <strong class="picker-count-num">{{ selectedCount }}</strong> 项
          </span>
          <button
            v-if="selectedCount > 0"
            type="button"
            class="text-button link clear-link"
            :disabled="busy"
            @click="clearSelection"
          >清空已选</button>
        </div>
        <div class="form-actions">
          <button type="button" :disabled="busy" @click="emit('close')">取消</button>
          <button
            type="button"
            class="primary"
            :disabled="busy || selectedCount === 0"
            @click="confirmImport"
          >
            <LoaderCircle v-if="busy" class="spin" :size="15" aria-hidden="true" />
            <Check v-else :size="15" aria-hidden="true" />
            {{ busy ? '正在加入…' : '加入待处理' }}
          </button>
        </div>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.candidate-picker { width: min(640px, calc(100% - 28px)); }
.picker-search-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.picker-search-bar .search-field { display: flex; align-items: center; position: relative; flex: 1; min-width: 0; }
.picker-search-bar .search-field input { width: 100%; }
.picker-selection-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding: 4px 2px 10px;
  font-size: 12.5px;
}
.picker-select-all {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  color: var(--text);
  font-weight: 500;
}
.limit-warning { color: var(--warning-ink); font-weight: 550; }
.candidate-option { grid-template-columns: auto minmax(0, 1fr); align-items: start; padding: 11px 13px; }
.candidate-option input { margin-top: 2px; }
.candidate-option small { margin-top: 2px; line-height: 1.45; }
.picker-pager :deep(.pager) { border-top: 0; padding: 10px 0 0; }
.picker-count-wrap { display: inline-flex; align-items: center; gap: 10px; font-size: 13px; font-variant-numeric: tabular-nums; }
.picker-count-num { color: var(--text); }
.clear-link { font-size: 12.5px; }
@media (max-width: 720px) {
  .picker-search-bar { flex-wrap: wrap; }
  .picker-search-bar .search-field { flex: 1 1 180px; }
  .picker-actions { flex-direction: column; align-items: stretch; }
  .picker-count-wrap { justify-content: space-between; }
  .picker-actions .form-actions { justify-content: flex-end; }
}
</style>
