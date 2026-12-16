<script setup lang="ts">
import { computed, ref, shallowRef, useId } from 'vue';
import { AlertTriangle, LoaderCircle, RefreshCw } from 'lucide-vue-next';
import { ApiError, dateLabel, errorMessage, payload, type Page } from '../../api';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';
import Modal from '../../components/Modal.vue';
import {
  collection,
  completedAtLabel,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  type Requirement,
  type RequirementListStatus,
} from './contracts';

const props = defineProps<{ item: Requirement }>();
const emit = defineEmits<{ close: []; saved: [item: Requirement]; reloaded: [item: Requirement] }>();

const baseline = ref<Requirement>({ ...props.item });
const title = ref(props.item.title);
const description = ref(props.item.description ?? '');
const dueDate = ref(props.item.dueDate ?? '');
const busy = ref(false);
const reloading = ref(false);
const error = ref('');
const conflict = ref(false);
const conflictRevision = ref(props.item.revision);
const serverSnapshot = shallowRef<Requirement | null>(null);
const formId = useId();

const locked = computed(() => busy.value || reloading.value);
const draftChanges = computed(() => {
  const changes: Partial<Pick<Requirement, 'title' | 'description' | 'dueDate'>> = {};
  const nextTitle = title.value.trim();
  const nextDesc = description.value.trim() || null;
  const nextDue = dueDate.value || null;
  if (nextTitle !== baseline.value.title) changes.title = nextTitle;
  if (nextDesc !== baseline.value.description) changes.description = nextDesc;
  if (nextDue !== baseline.value.dueDate) changes.dueDate = nextDue;
  return changes;
});
const canSave = computed(() =>
  !locked.value && !conflict.value && title.value.trim().length > 0 && Object.keys(draftChanges.value).length > 0,
);

function handleTextareaKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSave.value) {
    event.preventDefault();
    void save();
  }
}

async function save() {
  if (!canSave.value) return;
  const patch = { revision: baseline.value.revision, ...draftChanges.value };

  busy.value = true;
  error.value = '';
  try {
    const updated = await api<Requirement>(
      `${collection}/${encodeURIComponent(baseline.value.id)}`,
      payload('PATCH', patch),
    );
    emit('saved', updated);
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 409 && failure.code === 'REVISION_CONFLICT') {
      conflict.value = true;
      conflictRevision.value = baseline.value.revision;
      error.value = '';
    } else {
      error.value = errorMessage(failure);
    }
  } finally {
    busy.value = false;
  }
}

async function findRecordInStatus(
  targetStatus: RequirementListStatus,
  id: string,
  query?: string,
): Promise<Requirement | null> {
  let cursor: string | null = null;
  for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
    const params = new URLSearchParams({ status: targetStatus, limit: '100' });
    if (query) params.set('q', query);
    if (cursor) params.set('cursor', cursor);
    const result: Page<Requirement> = await api<Page<Requirement>>(`${collection}?${params}`);
    const hit = result.items.find((entry) => entry.id === id);
    if (hit) return hit;
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return null;
}

async function reloadCurrentRecord() {
  if (locked.value) return;
  reloading.value = true;
  error.value = '';
  const targetId = baseline.value.id;
  const currentStatus: RequirementListStatus = baseline.value.status === 'completed' ? 'completed' : 'pending';
  const otherStatus: RequirementListStatus = currentStatus === 'pending' ? 'completed' : 'pending';
  try {
    const latest =
      (await findRecordInStatus(currentStatus, targetId, baseline.value.title)) ??
      (await findRecordInStatus(currentStatus, targetId)) ??
      (await findRecordInStatus(otherStatus, targetId));
    if (!latest) {
      error.value = '未找到该需求的最新记录，请关闭弹窗并刷新列表核对。';
      return;
    }
    const changes = draftChanges.value;
    if (!('title' in changes)) title.value = latest.title;
    if (!('description' in changes)) description.value = latest.description ?? '';
    if (!('dueDate' in changes)) dueDate.value = latest.dueDate ?? '';
    baseline.value = { ...latest };
    serverSnapshot.value = { ...latest };
    conflict.value = false;
    emit('reloaded', latest);
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    reloading.value = false;
  }
}

function adoptServerSnapshot() {
  const latest = serverSnapshot.value;
  if (!latest || locked.value) return;
  title.value = latest.title;
  description.value = latest.description ?? '';
  dueDate.value = latest.dueDate ?? '';
}
</script>

<template>
  <Modal title="编辑需求" :busy="locked" @close="emit('close')">
    <div class="edit-meta">
      <span class="badge state-dot" :class="baseline.status === 'completed' ? 'green' : 'amber'">
        {{ baseline.status === 'completed' ? '已完成' : '待处理' }}
      </span>
      <span class="mono">修订 #{{ baseline.revision }}</span>
      <span>
        {{ baseline.status === 'completed'
          ? '完成时间 ' + completedAtLabel(baseline.completedAt)
          : '创建于 ' + dateLabel(baseline.createdAt) }}
      </span>
    </div>

    <div v-if="conflict" class="feedback warning conflict-banner" role="alert">
      <div class="conflict-head">
        <AlertTriangle :size="17" aria-hidden="true" />
        <div>
          <strong>此需求已被其他管理员更新（当前编辑基于修订 #{{ conflictRevision }}）</strong>
          <p class="conflict-desc">你的修改内容已完整保留。请先重新加载当前记录，核对后再提交保存。</p>
        </div>
      </div>
      <div class="conflict-actions">
        <button type="button" class="compact" :disabled="reloading" @click="reloadCurrentRecord">
          <RefreshCw :size="14" :class="{ spin: reloading }" aria-hidden="true" />
          {{ reloading ? '正在加载…' : '重新加载当前记录' }}
        </button>
      </div>
    </div>

    <div v-if="serverSnapshot" class="server-snapshot" role="status">
      <div class="server-snapshot-head">
        <strong>已载入服务器最新版本（修订 #{{ serverSnapshot.revision }}）· 下方草稿已保留</strong>
        <button type="button" class="compact" :disabled="locked" @click="adoptServerSnapshot">采用服务器内容</button>
      </div>
      <dl>
        <dt>状态</dt>
        <dd>{{ serverSnapshot.status === 'completed' ? '已完成' : '待处理' }}</dd>
        <dt>标题</dt>
        <dd>{{ serverSnapshot.title }}</dd>
        <dt>说明</dt>
        <dd>{{ serverSnapshot.description || '—' }}</dd>
        <dt>预计完成</dt>
        <dd class="mono">{{ serverSnapshot.dueDate || '未排期' }}</dd>
      </dl>
    </div>

    <Feedback :error="error" />

    <form :id="formId" class="stack-form" @submit.prevent="save">
      <div class="field-group">
        <div class="field-label-row">
          <label :for="formId + '-title'">标题<span class="req-star" aria-hidden="true">*</span></label>
          <span class="field-count mono">{{ title.length }} / {{ MAX_TITLE_LENGTH }}</span>
        </div>
        <input
          :id="formId + '-title'"
          v-model="title"
          type="text"
          required
          :maxlength="MAX_TITLE_LENGTH"
          data-initial-focus
          :disabled="locked"
        />
      </div>

      <div class="field-group">
        <div class="field-label-row">
          <label :for="formId + '-desc'">说明（选填）</label>
          <span class="field-row-tools">
            <button
              v-if="description"
              type="button"
              class="text-button link clear-link"
              :disabled="locked"
              @click="description = ''"
            >清空说明</button>
            <span class="field-count mono">{{ description.length }} / {{ MAX_DESCRIPTION_LENGTH }}</span>
          </span>
        </div>
        <textarea
          :id="formId + '-desc'"
          v-model="description"
          rows="4"
          :maxlength="MAX_DESCRIPTION_LENGTH"
          placeholder="暂无说明，可按需补充"
          :disabled="locked"
          @keydown="handleTextareaKeydown"
        />
      </div>

      <div class="field-group">
        <label class="field-label-row" :for="formId + '-due'">预计完成日期（选填）</label>
        <div class="field-inline-action">
          <input :id="formId + '-due'" v-model="dueDate" type="date" :disabled="locked" />
          <button v-if="dueDate" type="button" class="compact" :disabled="locked" @click="dueDate = ''">清空日期</button>
        </div>
        <small class="muted">
          {{ dueDate ? '清空日期并保存后将恢复为「未排期」。' : '当前无预计完成日期；填写后按日历日期 YYYY-MM-DD 保存。' }}
        </small>
      </div>
    </form>

    <template #footer>
      <div class="form-actions">
        <button type="button" :disabled="locked" @click="emit('close')">取消</button>
        <button type="submit" :form="formId" class="primary" :disabled="!canSave">
          <LoaderCircle v-if="busy" class="spin" :size="15" aria-hidden="true" />
          {{ busy ? '正在保存…' : '保存修改' }}
        </button>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
.edit-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding: 8px 11px;
  margin-bottom: 14px;
  border-radius: var(--control-radius);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  font-size: 12.5px;
  color: var(--secondary);
}
.conflict-banner {
  flex-direction: column;
  align-items: stretch;
  gap: 10px;
}
.conflict-head {
  display: flex;
  align-items: flex-start;
  gap: 9px;
}
.conflict-head svg { margin-top: 2px; }
.conflict-desc { margin-top: 3px; font-size: 13px; }
.conflict-actions { padding-left: 26px; display: flex; flex-wrap: wrap; gap: 8px; }
.server-snapshot {
  padding: 12px 13px;
  margin-bottom: 14px;
  border-radius: var(--control-radius);
  background: var(--info-surface);
  border: 1px solid var(--control-border);
  display: grid;
  gap: 8px;
  font-size: 12.5px;
}
.server-snapshot-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.server-snapshot-head strong { color: var(--info-ink); font-size: 12.5px; }
.server-snapshot dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 10px; margin: 0; }
.server-snapshot dt { color: var(--secondary); }
.server-snapshot dd { color: var(--text); overflow-wrap: anywhere; }
.field-group { display: grid; gap: 6px; min-width: 0; }
.field-label-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
  font-weight: 550;
  color: var(--text);
}
.field-row-tools { display: inline-flex; align-items: center; gap: 10px; }
.clear-link { font-size: 12px; }
.req-star { color: var(--danger-ink); margin-left: 2px; }
.field-count { font-size: 11.5px; font-weight: 400; color: var(--muted-ink); }
.field-inline-action { display: flex; align-items: center; gap: 8px; }
.field-inline-action input { flex: 1; min-width: 0; }
</style>
