<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { dateLabel, errorMessage } from '../api';
import { api } from '../session';
import ListState from '../components/ListState.vue';
import PageHeading from '../components/PageHeading.vue';
import RecordTable from '../components/RecordTable.vue';

type Report = { enabled: boolean; outbox: { topic: string; pending: number; oldestPendingAt?: string }[]; states: Record<string, number> };
const labels: Record<string, string> = {
  queued: '待派发', ready: '待执行', running: '执行中', succeeded: '成功', failed: '失败', skipped: '已跳过', cancelled: '已取消',
};
const topics: Record<string, string> = {
  'conversation.interactive': '普通对话', 'conversation.scheduled': '定时对话', 'schedule.run': '定时任务', 'result.conversation': '报告交付',
};
const report = ref<Report>();
const loading = ref(false);
const error = ref('');
const controller = new AbortController();
async function load() {
  loading.value = true;
  error.value = '';
  try { report.value = await api<Report>('/v1/admin/scheduled-work', { signal: controller.signal }); }
  catch (failure) { if (!controller.signal.aborted) error.value = errorMessage(failure); }
  finally { loading.value = false; }
}
void load();
onBeforeUnmount(() => controller.abort());
</script>

<template>
  <section>
    <PageHeading title="定时任务监控" />
    <p v-if="report">{{ report.enabled ? '定时任务已启用' : '定时任务已关闭' }}</p>
    <button type="button" :disabled="loading" @click="load">刷新</button>
    <dl v-if="report" class="schedule-states">
      <div v-for="(label, state) in labels" :key="state"><dt>{{ label }}</dt><dd>{{ report.states[state] ?? 0 }}</dd></div>
    </dl>
    <RecordTable label="待发布消息" :loading="loading">
      <table>
        <thead><tr><th scope="col">工作类型</th><th scope="col">待发布</th><th scope="col">最早待发布时间</th></tr></thead>
        <tbody><tr v-for="item in report?.outbox" :key="item.topic">
          <td>{{ topics[item.topic] ?? item.topic }}</td><td>{{ item.pending }}</td>
          <td>{{ item.oldestPendingAt ? dateLabel(item.oldestPendingAt) : '—' }}</td>
        </tr></tbody>
      </table>
      <template #footer><ListState :loading="loading" :error="error" :empty="!report?.outbox.length" empty-text="暂无派发记录。" @retry="load" /></template>
    </RecordTable>
  </section>
</template>

<style scoped>
.schedule-states { display: flex; flex-wrap: wrap; gap: 1rem 2rem; }
.schedule-states dd { margin: .3rem 0 0; font-weight: 600; }
</style>
