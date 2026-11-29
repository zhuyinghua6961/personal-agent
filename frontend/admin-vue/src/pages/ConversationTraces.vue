<script setup lang="ts">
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
  query: string; answer: string;
  steps: { id: string; kind: string; status: string; providerId?: string; modelId?: string; summary?: string;
    errorCode?: string; startedAt: string; finishedAt?: string; durationMs?: number }[];
}
const form = ref({ accountId: '', conversationId: '', status: '', from: '', to: '' });
const filterError = ref('');
const selected = ref('');
const detail = ref<Detail>();
const detailError = ref('');
let pending: AbortController | undefined;
const { items, loading, error, number, hasPrevious, hasNext, previous, next, refresh, reset } = usePage<Turn>(route);

function close() {
  pending?.abort();
  selected.value = '';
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

async function open(id: string) {
  close();
  selected.value = id;
  const controller = new AbortController();
  pending = controller;
  try {
    const result = await adminRequest<Detail>(route + '/' + id, { signal: controller.signal });
    if (!controller.signal.aborted) detail.value = result;
  } catch (error) {
    if (!controller.signal.aborted) detailError.value = errorMessage(error);
  }
}

const timestamp = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });
</script>

<template>
  <section>
    <header class="page-heading"><h1>对话轨迹</h1></header>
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
        <div class="surface audit-table-frame" :aria-busy="loading">
          <div class="table-scroll" tabindex="0" role="region" aria-label="对话轨迹列表">
            <table class="audit-table">
              <thead><tr><th>时间</th><th>用户</th><th>对话</th><th>问题</th><th>状态</th><th>详情</th></tr></thead>
              <tbody>
                <tr v-for="item in items" :key="item.id" :class="{ selected: selected === item.id }">
                  <td class="date-cell">{{ dateLabel(item.queuedAt) }}</td><td>{{ item.accountId }}</td>
                  <td class="audit-target" :title="item.conversationId">{{ item.conversationId }}</td>
                  <td class="audit-target" :title="item.query">{{ item.query }}</td><td>{{ states[item.status] }}</td>
                  <td><button class="text-button link" @click="open(item.id)">查看</button></td>
                </tr>
              </tbody>
            </table>
          </div>
          <ListState :loading="loading" :error="error" :empty="!items.length" empty-text="没有匹配的对话" @retry="refresh" />
          <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="loading" @previous="previous" @next="next" />
        </div>
      </div>
      <SidePanel v-if="selected" title="轮次详情" @close="close">
        <Feedback :error="detailError" />
        <p v-if="!detail && !detailError" role="status">正在加载…</p>
        <div v-if="detail" class="audit-detail">
          <div><h3>问题</h3><div class="detail-field trace-text">{{ detail.query }}</div></div>
          <div><h3>回答</h3><div class="detail-field trace-text">{{ detail.answer || '暂无回答' }}</div></div>
          <div><h3>执行过程</h3>
            <p v-if="!detail.steps.length" class="muted">暂无执行记录</p>
            <ol v-else class="trace-steps">
              <li v-for="step in detail.steps" :key="step.id">
                <strong>{{ kinds[step.kind] || step.kind }}</strong> · {{ states[step.status] }}
                <div v-if="step.modelId">{{ step.modelId }}</div>
                <small>{{ timestamp(step.startedAt) }}<template v-if="step.finishedAt"> → {{ timestamp(step.finishedAt) }} · {{ step.durationMs }} ms</template></small>
                <div v-if="step.summary" class="trace-text">{{ step.summary }}</div>
                <div v-if="step.errorCode" class="trace-text">{{ step.errorCode }}</div>
              </li>
            </ol>
          </div>
        </div>
      </SidePanel>
    </div>
  </section>
</template>

<style scoped>
.trace-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.trace-steps { padding-inline-start: 1.4rem; overflow-wrap: anywhere; }
.trace-steps li { padding-block: .4rem; }
</style>
