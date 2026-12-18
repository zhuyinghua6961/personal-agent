<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { LoaderCircle } from 'lucide-vue-next';
import { errorMessage, payload } from '../../api';
import { api } from '../../session';
import Feedback from '../../components/Feedback.vue';
import Modal from '../../components/Modal.vue';
import {
  collection,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  type Requirement,
  type RequirementListStatus,
} from './contracts';

const emit = defineEmits<{ close: []; created: [item: Requirement] }>();

const title = ref('');
const description = ref('');
const dueDate = ref('');
const status = ref<RequirementListStatus>('pending');
const completedAt = ref('');
const busy = ref(false);
const error = ref('');
const formId = useId();
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
let submission: { serialized: string; key: string } | undefined;

const canSubmit = computed(() => !busy.value && title.value.trim().length > 0);

function selectStatus(next: RequirementListStatus) {
  if (busy.value) return;
  status.value = next;
  if (next === 'pending') completedAt.value = '';
  error.value = '';
}

function handleTextareaKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit.value) {
    event.preventDefault();
    void submit();
  }
}

async function submit() {
  if (busy.value) return;
  const trimmedTitle = title.value.trim();
  if (!trimmedTitle) {
    error.value = '请输入需求标题。';
    return;
  }

  const input: Record<string, string> = { title: trimmedTitle };
  const trimmedDesc = description.value.trim();
  if (trimmedDesc) input.description = trimmedDesc;
  if (dueDate.value) input.dueDate = dueDate.value;
  if (status.value === 'completed') {
    input.status = 'completed';
    if (completedAt.value) {
      const parsed = new Date(completedAt.value);
      if (!Number.isFinite(parsed.getTime())) {
        error.value = '请输入有效的实际完成时间。';
        return;
      }
      input.completedAt = parsed.toISOString();
    }
  }

  const serialized = JSON.stringify(input);
  if (submission?.serialized !== serialized) {
    submission = { serialized, key: crypto.randomUUID() };
  }

  busy.value = true;
  error.value = '';
  try {
    const created = await api<Requirement>(collection, {
      ...payload('POST', input),
      headers: { 'Idempotency-Key': submission.key },
    });
    emit('created', created);
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Modal title="新增需求" :busy="busy" @close="emit('close')">
    <Feedback :error="error" />
    <form :id="formId" class="stack-form req-form" @submit.prevent="submit">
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
          placeholder="随手记一条需求标题，按 Enter 即可保存"
          data-initial-focus
          :disabled="busy"
        />
      </div>

      <div class="field-group">
        <div class="field-label-row">
          <label :for="formId + '-desc'">说明（选填）</label>
          <span class="field-count mono">{{ description.length }} / {{ MAX_DESCRIPTION_LENGTH }}</span>
        </div>
        <textarea
          :id="formId + '-desc'"
          v-model="description"
          rows="3"
          :maxlength="MAX_DESCRIPTION_LENGTH"
          placeholder="补充背景、验收要点或关联模块（可留空）"
          :disabled="busy"
          @keydown="handleTextareaKeydown"
        />
      </div>

      <div class="field-group">
        <label class="field-label-row" :for="formId + '-due'">预计完成日期（选填）</label>
        <div class="field-inline-action">
          <input :id="formId + '-due'" v-model="dueDate" type="date" :disabled="busy" />
          <button v-if="dueDate" type="button" class="compact" :disabled="busy" @click="dueDate = ''">清空</button>
        </div>
        <small class="muted">按日历日期 YYYY-MM-DD 记录，留空显示为「未排期」。</small>
      </div>

      <div class="field-group separated">
        <div class="field-label-row">
          <span>初始状态</span>
          <span class="field-count">默认待处理</span>
        </div>
        <div class="segmented req-status-segmented" role="group" aria-label="初始状态">
          <button
            type="button"
            :aria-pressed="status === 'pending'"
            :disabled="busy"
            @click="selectStatus('pending')"
          >待处理</button>
          <button
            type="button"
            :aria-pressed="status === 'completed'"
            :disabled="busy"
            @click="selectStatus('completed')"
          >已完成（补录历史）</button>
        </div>
        <small class="muted">
          {{ status === 'completed'
            ? '用于直接录入已经交付的旧功能，录入后进入「已完成」列表。'
            : '新需求默认记入待处理；如需补录已交付旧功能，可切换右侧「已完成」。' }}
        </small>
      </div>

      <div v-if="status === 'completed'" class="field-group">
        <label class="field-label-row" :for="formId + '-completed-at'">实际完成时间（选填）</label>
        <div class="field-inline-action">
          <input :id="formId + '-completed-at'" v-model="completedAt" type="datetime-local" :disabled="busy" />
          <button v-if="completedAt" type="button" class="compact" :disabled="busy" @click="completedAt = ''">清空</button>
        </div>
        <small class="muted">留空将显示为「未记录」；设备时区 {{ timezone }}。</small>
      </div>
    </form>

    <template #footer>
      <div class="form-actions">
        <button type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button type="submit" :form="formId" class="primary" :disabled="!canSubmit">
          <LoaderCircle v-if="busy" class="spin" :size="15" aria-hidden="true" />
          {{ busy ? '正在保存…' : status === 'completed' ? '录入已完成' : '保存需求' }}
        </button>
      </div>
    </template>
  </Modal>
</template>

<style scoped>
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
.req-star { color: var(--danger-ink); margin-left: 2px; }
.field-count { font-size: 11.5px; font-weight: 400; color: var(--muted-ink); }
.field-inline-action { display: flex; align-items: center; gap: 8px; }
.field-inline-action input { flex: 1; min-width: 0; }
.req-status-segmented { margin-bottom: 0; width: fit-content; }
@media (max-width: 720px) {
  .req-status-segmented { width: 100%; display: grid; grid-template-columns: 1fr 1fr; }
}
</style>
