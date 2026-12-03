<script setup lang="ts">
import RecordTable from '../components/RecordTable.vue';
import PageHeading from '../components/PageHeading.vue';
import { onBeforeUnmount, ref } from 'vue';
import { Search } from 'lucide-vue-next';
import { adminRequest, dateLabel, errorMessage } from '../api';
import { usePage } from '../paging';
import Feedback from '../components/Feedback.vue';
import ListState from '../components/ListState.vue';
import Pager from '../components/Pager.vue';
import SidePanel from '../components/SidePanel.vue';

const route = '/v1/admin/conversation-traces';
const states: Record<string, string> = { queued: '排队中', generating: '执行中', completed: '已完成', running: '进行中', failed: '失败' };
const kinds: Record<string, string> = {
  retry: '重试',
  queue: '排队', model: '问答模型', intent: '意图识别', ocr: 'OCR', document: '文档解析',
  web_search: '网页搜索', web_fetch: '网页读取', reasoning: '公开推理状态', fallback: '切换备用模型',
};
interface Turn {
  id: string; accountId: string; conversationId: string; status: string; queuedAt: string; query: string; answer: string;
}
interface Detail {
  query: string; answer: string; status: string; userMessageId: string; assistantMessageId: string;
  steps: { id: string; kind: string; status: string; providerId?: string; modelId?: string; summary?: string;
    errorCode?: string; startedAt: string; finishedAt?: string; durationMs?: number }[];
}
const form = ref({ accountId: '', conversationId: '', status: '', from: '', to: '' });
const filterError = ref('');
const selected = ref<Turn>();
const detail = ref<Detail>();
const detailError = ref('');
let pending: AbortController | undefined;
const { items, loading, error, number, hasPrevious, hasNext, previous, next, refresh, reset } = usePage<Turn>(route);

function close() {
  pending?.abort();
  selected.value = undefined;
  detail.value = undefined;
  detailError.value = '';
}
onBeforeUnmount(close);

function filter() {
  const params = new URLSearchParams();
  for (const [key, raw] of Object.entries(form.value)) {
    const value = raw.trim();
    if (!value) continue;
    params.set(key, key === 'from' || key === 'to' ? new Date(value).toISOString() : value);
  }
  if (form.value.from && form.value.to && form.value.from >= form.value.to) {
    filterError.value = '结束时间须晚于开始时间。';
    return;
  }
  filterError.value = '';
  close();
  reset(params.toString());
}

async function open(turn: Turn) {
  close();
  selected.value = turn;
  const controller = new AbortController();
  pending = controller;
  try {
    const result = await adminRequest<Detail>(route + '/' + turn.id, { signal: controller.signal });
    if (!controller.signal.aborted) {
      const steps = [...result.steps].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
      detail.value = { ...result, steps };
    }
  } catch (error) {
    if (!controller.signal.aborted) detailError.value = errorMessage(error);
  }
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const timestamp = (value: string) => clock.format(new Date(value));
</script>

<template>
  <section>
    <PageHeading title="对话轨迹" />
    <div class="split-page audit-layout" :class="{ 'with-side': selected }">
      <div class="split-main">
        <form class="filters audit-filters surface" @submit.prevent="filter">
          <label>用户<input v-model="form.accountId" maxlength="256" placeholder="用户 ID" /></label>
          <label>对话<input v-model="form.conversationId" maxlength="36" placeholder="对话 ID" /></label>
          <label>状态<select v-model="form.status">
            <option value="">全部状态</option>
            <option v-for="state in ['queued', 'generating', 'completed', 'failed']" :key="state" :value="state">{{ states[state] }}</option>
          </select></label>
          <label>开始时间<input v-model="form.from" type="datetime-local" /></label>
          <label>结束时间<input v-model="form.to" type="datetime-local" /></label>
          <button class="primary" type="submit"><Search :size="16" />查询</button>
        </form>
        <Feedback :error="filterError" />
        <RecordTable label="对话轨迹列表" :loading="loading" sticky-actions>
            <table class="audit-table">
              <thead><tr><th scope="col">时间</th><th scope="col">用户</th><th scope="col">对话</th><th scope="col">问题</th><th scope="col">状态</th><th scope="col">详情</th></tr></thead>
              <tbody>
                <tr v-for="item in items" :key="item.id" :class="{ selected: selected?.id === item.id }">
                  <td class="date-cell">{{ dateLabel(item.queuedAt) }}</td><td>{{ item.accountId }}</td>
                  <td class="audit-target mono" :title="item.conversationId">{{ item.conversationId }}</td>
                  <td class="audit-target" :title="item.query">{{ item.query }}</td>
                  <td><span class="badge state-dot" :class="item.status === 'failed' ? 'red' : item.status === 'completed' ? 'green' : 'amber'">{{ states[item.status] }}</span></td>
                  <td><button class="text-button link" @click="open(item)">查看</button></td>
                </tr>
              </tbody>
            </table>
          <template #footer>
            <ListState :loading="loading" :error="error" :empty="!items.length" empty-text="没有匹配的对话" @retry="refresh" />
            <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="loading" @previous="previous" @next="next" />
          </template>
        </RecordTable>
      </div>
      <SidePanel v-if="selected" title="轮次详情" @close="close">
        <Feedback :error="detailError" />
        <button v-if="detailError" type="button" @click="open(selected)">重试加载</button>
        <p v-else-if="!detail" role="status">正在加载轮次…</p>
        <div v-if="detail" class="audit-detail">
          <dl class="metadata trace-meta">
            <dt>开始时间</dt><dd><time :datetime="selected.queuedAt">{{ dateLabel(selected.queuedAt) }}</time></dd>
            <dt>状态</dt><dd>{{ states[detail.status] }}</dd>
            <dt>对话 ID</dt><dd class="mono" translate="no">{{ selected.conversationId }}</dd>
          </dl>
          <ol class="trace-timeline">
            <li>
              <h3>用户提问</h3>
              <small class="mono muted trace-id" translate="no">{{ detail.userMessageId }}</small>
              <p class="trace-text">{{ detail.query }}</p>
            </li>
            <li>
              <h3>执行过程</h3>
              <p v-if="!detail.steps.length" class="muted">暂无执行记录</p>
              <ol v-else class="trace-steps">
                <li v-for="step in detail.steps" :key="step.id">
                  <div class="trace-step-heading">
                    <strong>{{ kinds[step.kind] || step.kind }}</strong>
                    <span class="badge" :class="step.status === 'failed' ? 'red' : 'gray'">{{ states[step.status] }}</span>
                  </div>
                  <small class="muted"><time :datetime="step.startedAt">{{ timestamp(step.startedAt) }}</time><template v-if="step.finishedAt"> 至 <time :datetime="step.finishedAt">{{ timestamp(step.finishedAt) }}</time> · {{ step.durationMs }}&nbsp;ms</template></small>
                  <div v-if="step.modelId" class="mono muted" translate="no">{{ step.modelId }}</div>
                  <p v-if="step.summary" class="trace-text">{{ step.summary }}</p>
                  <p v-if="step.errorCode" class="trace-error mono" translate="no">{{ step.errorCode }}</p>
                </li>
              </ol>
            </li>
            <li>
              <h3>助手回答</h3>
              <small class="mono muted trace-id" translate="no">{{ detail.assistantMessageId }}</small>
              <p class="trace-text">{{ detail.answer || (detail.status === 'failed' ? '此轮未生成回答。' : '暂无回答。') }}</p>
            </li>
          </ol>
        </div>
      </SidePanel>
    </div>
  </section>
</template>

<style scoped>
.trace-meta { padding-block-end: 13px; border-block-end: 1px solid var(--divider); }
.trace-timeline, .trace-steps { list-style: none; margin: 0; padding: 0; overflow-wrap: anywhere; }
.trace-timeline > li { position: relative; padding: 0 0 16px 15px; border-inline-start: 1px solid var(--divider); }
.trace-timeline > li::before {
  content: ""; position: absolute; inset: 5px auto auto -4px;
  width: 7px; height: 7px; border-radius: 50%; background: var(--accent);
}
.trace-timeline > li:last-child { padding-block-end: 0; }
.trace-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.trace-id { display: block; margin-block-end: 6px; }
.trace-steps li { padding-block: 8px; border-block-end: 1px solid var(--divider); }
.trace-step-heading { display: flex; flex-wrap: wrap; gap: 5px 9px; align-items: baseline; }
.trace-error { margin-top: 4px; color: var(--danger-ink); }
time { font-variant-numeric: tabular-nums; }
</style>
