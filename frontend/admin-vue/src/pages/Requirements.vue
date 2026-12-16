<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { Check, CircleAlert, ListPlus, LoaderCircle, Plus, RefreshCw, Search } from 'lucide-vue-next';
import { dateLabel, errorMessage } from '../api';
import { usePage } from '../paging';
import { api } from '../session';
import Feedback from '../components/Feedback.vue';
import FilterToolbar from '../components/FilterToolbar.vue';
import ListState from '../components/ListState.vue';
import PageHeading from '../components/PageHeading.vue';
import Pager from '../components/Pager.vue';
import RecordTable from '../components/RecordTable.vue';
import CandidateImportModal from './requirements/CandidateImportModal.vue';
import RequirementCreateModal from './requirements/RequirementCreateModal.vue';
import RequirementEditModal from './requirements/RequirementEditModal.vue';
import {
  collection,
  completedAtLabel,
  isOverdueDueDate,
  MAX_TITLE_LENGTH,
  type Requirement,
  type RequirementListStatus,
} from './requirements/contracts';

const status = ref<RequirementListStatus>('pending');
const search = ref('');
const activeQuery = ref('');
const notice = ref('');
const actionError = ref('');
const failedComplete = shallowRef<Requirement | null>(null);
const completingId = ref<string | null>(null);

const creating = ref(false);
const editing = shallowRef<Requirement | null>(null);
const importing = ref(false);

const sectionRef = ref<HTMLElement>();
const createTrigger = ref<HTMLButtonElement>();
const importTrigger = ref<HTMLButtonElement>();
const retryCompleteTrigger = ref<HTMLButtonElement>();

let editTriggerId: string | null = null;
let pendingFocusTargetId: string | null = null;

const { items, loading, error: listError, number, hasPrevious, hasNext, previous, next, refresh, reset } =
  usePage<Requirement>(collection, 20);

const hasOpenModal = computed(() => creating.value || Boolean(editing.value) || importing.value);
const tableLabel = computed(() => (status.value === 'pending' ? '待处理需求列表' : '已完成需求列表'));
const emptyText = computed(() => {
  if (activeQuery.value) {
    return status.value === 'pending' ? '没有匹配的待处理需求' : '没有匹配的已完成需求';
  }
  return status.value === 'pending'
    ? '暂无待处理需求，可点击右上角「新增需求」或「从路线图添加」。'
    : '暂无已完成需求';
});

function buildFilterQuery(targetStatus: RequirementListStatus, query: string): string {
  const params = new URLSearchParams({ status: targetStatus });
  if (query) params.set('q', query);
  return params.toString();
}

function reloadFromFirstPage(targetStatus = status.value, query = activeQuery.value) {
  status.value = targetStatus;
  activeQuery.value = query;
  search.value = query;
  reset(buildFilterQuery(targetStatus, query));
}

function switchStatus(nextStatus: RequirementListStatus) {
  if (status.value === nextStatus && !listError.value) return;
  actionError.value = '';
  failedComplete.value = null;
  reloadFromFirstPage(nextStatus, activeQuery.value);
}

function submitSearch() {
  actionError.value = '';
  failedComplete.value = null;
  reloadFromFirstPage(status.value, search.value.trim());
}

function focusTableRegion() {
  sectionRef.value?.querySelector<HTMLElement>('.table-scroll')?.focus({ preventScroll: true });
}

watch(loading, async (isLoading) => {
  if (isLoading) return;
  if (!listError.value && items.value.length === 0 && hasPrevious.value) {
    previous();
    return;
  }
  if (pendingFocusTargetId && !hasOpenModal.value) {
    const targetId = pendingFocusTargetId;
    pendingFocusTargetId = null;
    await nextTick();
    if (targetId === '__table__') {
      focusTableRegion();
    } else {
      const element = document.getElementById(targetId);
      if (element) element.focus({ preventScroll: true });
      else focusTableRegion();
    }
  }
});

function openCreate() {
  actionError.value = '';
  failedComplete.value = null;
  creating.value = true;
}

function closeCreate() {
  creating.value = false;
  void nextTick(() => createTrigger.value?.focus({ preventScroll: true }));
}

function handleCreated(created: Requirement) {
  creating.value = false;
  const targetStatus: RequirementListStatus = created.status === 'completed' ? 'completed' : 'pending';
  const switched = status.value !== targetStatus;
  const nextQuery =
    activeQuery.value && !created.title.toLowerCase().includes(activeQuery.value.toLowerCase())
      ? ''
      : activeQuery.value;
  reloadFromFirstPage(targetStatus, nextQuery);
  notice.value =
    targetStatus === 'completed'
      ? `已录入历史功能「${created.title}」${switched ? '，已切换至「已完成」列表' : ''}。`
      : `已新增需求「${created.title}」${switched ? '，已切换至「待处理」列表' : ''}。`;
  actionError.value = '';
  failedComplete.value = null;
  void nextTick(() => createTrigger.value?.focus({ preventScroll: true }));
}

function openEdit(item: Requirement, event: MouseEvent) {
  if (completingId.value === item.id) return;
  actionError.value = '';
  failedComplete.value = null;
  editTriggerId = (event.currentTarget as HTMLElement | null)?.id || `req-edit-${item.id}`;
  editing.value = item;
}

function closeEdit() {
  const restoreId = editTriggerId;
  editing.value = null;
  editTriggerId = null;
  if (!restoreId) return;
  void nextTick(() => {
    const element = document.getElementById(restoreId);
    if (element) element.focus({ preventScroll: true });
    else if (loading.value) pendingFocusTargetId = restoreId;
    else focusTableRegion();
  });
}

function handleEdited(updated: Requirement) {
  const restoreId = editTriggerId;
  editing.value = null;
  editTriggerId = null;
  pendingFocusTargetId = restoreId ?? '__table__';
  notice.value = `已保存对「${updated.title}」的修改。`;
  actionError.value = '';
  failedComplete.value = null;
  refresh();
}

function openImport() {
  actionError.value = '';
  failedComplete.value = null;
  importing.value = true;
}

function closeImport() {
  importing.value = false;
  void nextTick(() => importTrigger.value?.focus({ preventScroll: true }));
}

function handleImported({ importedCount, requestedCount }: { importedCount: number; requestedCount: number }) {
  importing.value = false;
  const skipped = requestedCount - importedCount;
  reloadFromFirstPage('pending', '');
  notice.value =
    skipped > 0
      ? `已从路线图加入 ${importedCount} 条需求到待处理，另有 ${skipped} 条已被其他管理员先一步加入。`
      : `已从路线图加入 ${importedCount} 条需求到待处理。`;
  actionError.value = '';
  failedComplete.value = null;
  void nextTick(() => importTrigger.value?.focus({ preventScroll: true }));
}

async function completeRequirement(item: Requirement) {
  if (completingId.value) return;
  const currentRows = items.value;
  const rowIndex = currentRows.findIndex((entry) => entry.id === item.id);
  const sibling = currentRows[rowIndex + 1] ?? currentRows[rowIndex - 1];

  completingId.value = item.id;
  notice.value = '';
  actionError.value = '';
  failedComplete.value = null;
  let failed = false;
  try {
    const completed = await api<Requirement>(
      `${collection}/${encodeURIComponent(item.id)}/completion`,
      { method: 'PUT' },
    );
    notice.value = `已将「${completed.title}」标记为已完成（完成时间 ${completedAtLabel(completed.completedAt)}）。`;
    pendingFocusTargetId = sibling ? `req-done-${sibling.id}` : '__table__';
    refresh();
  } catch (failure) {
    failed = true;
    actionError.value = `标记完成「${item.title}」失败：${errorMessage(failure)}`;
    failedComplete.value = item;
  } finally {
    completingId.value = null;
  }
  if (failed) {
    await nextTick();
    retryCompleteTrigger.value?.focus({ preventScroll: true });
  }
}
</script>

<template>
  <section ref="sectionRef" class="requirements-page">
    <PageHeading title="需求池">
      <button id="req-import-btn" ref="importTrigger" type="button" class="outline" @click="openImport">
        <ListPlus :size="16" aria-hidden="true" />从路线图添加
      </button>
      <button id="req-create-btn" ref="createTrigger" type="button" class="primary" @click="openCreate">
        <Plus :size="16" aria-hidden="true" />新增需求
      </button>
    </PageHeading>

    <FilterToolbar>
      <form class="filters requirements-filters" autocomplete="off" @submit.prevent="submitSearch">
        <div class="status-tabs" role="group" aria-label="需求状态">
          <button type="button" :aria-pressed="status === 'pending'" @click="switchStatus('pending')">待处理</button>
          <button type="button" :aria-pressed="status === 'completed'" @click="switchStatus('completed')">已完成</button>
        </div>
        <div class="search-field">
          <Search :size="16" aria-hidden="true" />
          <input
            v-model="search"
            name="q"
            type="search"
            :maxlength="MAX_TITLE_LENGTH"
            placeholder="按标题搜索需求"
            aria-label="按标题搜索需求"
            @search="!search.trim() && activeQuery && submitSearch()"
          />
        </div>
        <button type="submit">
          <Search :size="15" aria-hidden="true" />查询
        </button>
        <button
          type="button"
          class="icon-button bordered"
          aria-label="刷新列表"
          title="刷新列表"
          :disabled="loading"
          @click="refresh"
        >
          <RefreshCw :size="16" :class="{ spin: loading }" aria-hidden="true" />
        </button>
      </form>
    </FilterToolbar>

    <template v-if="!hasOpenModal">
      <div v-if="actionError" class="feedback error action-error-banner" role="alert">
        <div class="action-error-main">
          <CircleAlert :size="17" aria-hidden="true" />
          <span>{{ actionError }}</span>
        </div>
        <button
          v-if="failedComplete"
          ref="retryCompleteTrigger"
          type="button"
          class="compact"
          :disabled="Boolean(completingId)"
          @click="completeRequirement(failedComplete)"
        >
          <RefreshCw :size="14" aria-hidden="true" />重试标记完成
        </button>
      </div>
      <Feedback v-else :notice="notice" />
    </template>

    <RecordTable :label="tableLabel" :loading="loading" sticky-actions>
      <table class="requirements-table" :class="{ 'completed-mode': status === 'completed' }">
        <thead>
          <tr v-if="status === 'pending'">
            <th scope="col">需求</th>
            <th scope="col">预计完成</th>
            <th scope="col">创建时间</th>
            <th scope="col" class="col-actions">操作</th>
          </tr>
          <tr v-else>
            <th scope="col">需求</th>
            <th scope="col">完成时间</th>
            <th scope="col">预计完成</th>
            <th scope="col" class="col-actions">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in items" :key="item.id">
            <td>
              <button
                :id="'req-title-' + item.id"
                type="button"
                class="text-button row-title req-title-btn"
                :disabled="completingId === item.id"
                @click="openEdit(item, $event)"
              >{{ item.title }}</button>
              <small v-if="item.description" class="req-desc-preview" :title="item.description">
                {{ item.description }}
              </small>
            </td>

            <template v-if="status === 'pending'">
              <td class="date-cell">
                <template v-if="item.dueDate">
                  <span :class="{ 'date-overdue': isOverdueDueDate(item.dueDate) }">{{ item.dueDate }}</span>
                  <span v-if="isOverdueDueDate(item.dueDate)" class="overdue-pill">已逾期</span>
                </template>
                <span v-else class="empty-cell-label">未排期</span>
              </td>
              <td class="date-cell">{{ dateLabel(item.createdAt) }}</td>
              <td class="col-actions">
                <div class="row-links req-row-links">
                  <button
                    :id="'req-edit-' + item.id"
                    type="button"
                    class="text-button link"
                    :disabled="completingId === item.id"
                    @click="openEdit(item, $event)"
                  >编辑</button>
                  <button
                    :id="'req-done-' + item.id"
                    type="button"
                    class="compact outline"
                    :disabled="Boolean(completingId)"
                    @click="completeRequirement(item)"
                  >
                    <LoaderCircle v-if="completingId === item.id" class="spin" :size="13" aria-hidden="true" />
                    <Check v-else :size="13" aria-hidden="true" />
                    {{ completingId === item.id ? '提交中…' : '标记完成' }}
                  </button>
                </div>
              </td>
            </template>

            <template v-else>
              <td class="date-cell">
                <span :class="{ 'empty-cell-label': !item.completedAt }">{{ completedAtLabel(item.completedAt) }}</span>
              </td>
              <td class="date-cell">
                <span v-if="item.dueDate">{{ item.dueDate }}</span>
                <span v-else class="empty-cell-label">—</span>
              </td>
              <td class="col-actions">
                <div class="row-links req-row-links">
                  <button
                    :id="'req-edit-' + item.id"
                    type="button"
                    class="text-button link"
                    @click="openEdit(item, $event)"
                  >编辑</button>
                </div>
              </td>
            </template>
          </tr>
        </tbody>
      </table>

      <template #footer>
        <ListState
          :loading="loading"
          :error="listError"
          :empty="!items.length"
          :empty-text="emptyText"
          @retry="refresh"
        />
        <Pager
          :number="number"
          :has-previous="hasPrevious"
          :has-next="hasNext"
          :loading="loading"
          @previous="previous"
          @next="next"
        />
      </template>
    </RecordTable>

    <RequirementCreateModal v-if="creating" @close="closeCreate" @created="handleCreated" />
    <RequirementEditModal
      v-if="editing"
      :key="editing.id + ':' + editing.revision"
      :item="editing"
      @close="closeEdit"
      @saved="handleEdited"
      @reloaded="refresh"
    />
    <CandidateImportModal
      v-if="importing"
      @close="closeImport"
      @imported="handleImported"
      @refresh-list="refresh"
    />
  </section>
</template>

<style scoped>
.requirements-filters { align-items: center; }
.status-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  block-size: var(--filter-control-height, 36px);
  border: 1px solid var(--border);
  border-radius: var(--control-radius);
  background: var(--surface-subtle);
}
.status-tabs button {
  block-size: calc(var(--filter-control-height, 36px) - 6px);
  min-height: 30px;
  padding: 0 13px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--secondary);
  font-size: 13px;
  font-weight: 500;
}
.status-tabs button:hover:enabled { color: var(--text); background: transparent; }
.status-tabs button[aria-pressed="true"] {
  background: var(--surface);
  color: var(--text);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}
.requirements-filters .search-field { flex: 0 1 320px; width: min(100%, 320px); min-width: 180px; }
.requirements-filters .search-field input { width: 100%; }

.action-error-banner {
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
}
.action-error-main {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  flex: 1;
  min-width: min(100%, 220px);
}
.action-error-main svg { margin-top: 2px; }

.requirements-table { min-width: 640px; }
.requirements-table.completed-mode { min-width: 600px; }
.requirements-table :deep(tbody tr:last-child td),
.requirements-table tbody tr:last-child td { border-bottom: 0; }
.req-title-btn {
  white-space: normal;
  line-height: 1.4;
  font-weight: 550;
  color: var(--text);
}
.req-desc-preview {
  display: block;
  margin-top: 2px;
  max-width: 480px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.date-overdue { color: var(--warning-ink); font-weight: 550; }
.overdue-pill {
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: var(--pill-radius);
  background: var(--warning-surface);
  color: var(--warning-ink);
  font-size: 11px;
  font-weight: 600;
  vertical-align: 1px;
}
.empty-cell-label { color: var(--muted-ink); }
.col-actions { width: 1%; white-space: nowrap; text-align: end; }
.req-row-links { justify-content: flex-end; gap: 10px; }

@media (max-width: 720px) {
  .requirements-page :deep(.heading-actions) { width: 100%; gap: 8px; }
  .requirements-page :deep(.heading-actions button) { flex: 1; min-height: 40px; padding-inline: 10px; font-size: 13px; }
  .status-tabs { width: 100%; display: grid; grid-template-columns: 1fr 1fr; }
  .requirements-filters .search-field { flex: 1 1 160px; width: auto; min-width: 0; }
  .requirements-page :deep(.table-scroll) { scroll-padding-inline-end: 132px; }
  .requirements-table { min-width: 540px; }
  .requirements-table td:first-child { width: 204px; max-width: 204px; }
  .requirements-table.completed-mode { min-width: 500px; }
  .req-desc-preview { max-width: 184px; }
  .req-row-links { gap: 7px; }
  .req-row-links .compact { padding: 4px 8px; font-size: 12px; gap: 4px; }
}
</style>
