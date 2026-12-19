<script setup lang="ts">
import FeatureSettings from '../components/FeatureSettings.vue';
import { onBeforeUnmount, ref } from 'vue';
import { RefreshCw } from 'lucide-vue-next';
import { dateLabel, errorMessage } from '../api';
import { api } from '../session';
import ListState from '../components/ListState.vue';
import PageHeading from '../components/PageHeading.vue';
import RecordTable from '../components/RecordTable.vue';

type Report = { enabled: boolean; outbox: { topic: string; pending: number; oldestPendingAt?: string }[]; states: Record<string, number>;
  emailEnabled?: boolean; emailStates?: Record<string, number>; oldestPendingEmailAt?: string | null };
const emailLabels = { pending: '等待发送', sent: '邮件服务器已接收', failed: '失败', skipped: '已跳过', unknown: '投递结果未知' };
function emailCount(report: Report, state: keyof typeof emailLabels) {
  const counts = report.emailStates ?? {};
  return (counts[state] ?? 0) + (state === 'pending' ? (counts.preparing ?? 0) + (counts.sending ?? 0) : 0);
}
const labels: Record<string, string> = {
  queued: '待派发', ready: '待执行', running: '执行中', succeeded: '成功', failed: '失败', skipped: '已跳过', cancelled: '已取消',
};
const topics: Record<string, string> = {
  'conversation.interactive': '普通对话', 'conversation.scheduled': '定时对话', 'schedule.run': '定时任务', 'result.conversation': '报告交付',
};
const stateTones: Record<string, string> = { running: 'running', succeeded: 'success', failed: 'failed' };
const qqTopicPrefix = 'im.qq.';
const number = new Intl.NumberFormat('zh-CN');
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
    <PageHeading title="定时任务监控">
      <span v-if="report" class="schedule-enabled state-dot" :class="{ enabled: report.enabled }">
        {{ report.enabled ? '定时任务已启用' : '定时任务已关闭' }}
      </span>
      <button type="button" :disabled="loading" @click="load">
        <RefreshCw :size="16" :class="{ spin: loading }" aria-hidden="true" />{{ loading ? '刷新中…' : '刷新' }}
      </button>
    </PageHeading>

    <FeatureSettings :features="['scheduled_tasks', 'scheduled_task_email']" @changed="load" />

    <section v-if="report" class="surface schedule-overview" aria-labelledby="schedule-overview-title" :aria-busy="loading || undefined">
      <h2 id="schedule-overview-title">任务状态</h2>
      <dl class="schedule-states">
        <div v-for="(label, state) in labels" :key="state">
          <dt>{{ label }}</dt>
          <dd :class="(report.states[state] ?? 0) > 0 ? stateTones[state] : undefined">{{ number.format(report.states[state] ?? 0) }}</dd>
        </div>
      </dl>
    </section>

    <section v-if="report?.emailStates" class="surface schedule-overview" aria-labelledby="schedule-email-title" :aria-busy="loading || undefined">
      <h2 id="schedule-email-title">定时任务邮件</h2>
      <p class="muted">{{ report.emailEnabled ? '邮件通知已启用' : '邮件通知已关闭' }}</p>
      <dl class="schedule-states">
        <div v-for="(label, state) in emailLabels" :key="state">
          <dt>{{ label }}</dt>
          <dd>{{ number.format(emailCount(report, state)) }}</dd>
        </div>
      </dl>
      <p v-if="report.oldestPendingEmailAt" class="muted">
        最早等待发送 <time :datetime="report.oldestPendingEmailAt">{{ dateLabel(report.oldestPendingEmailAt) }}</time>
      </p>
    </section>

    <section aria-labelledby="schedule-queue-title">
      <h2 id="schedule-queue-title" class="schedule-queue-heading">待发布队列</h2>
      <RecordTable label="待发布消息" :loading="loading">
        <table class="schedule-table">
          <thead><tr><th scope="col">工作类型</th><th scope="col">待发布</th><th scope="col">最早待发布时间</th></tr></thead>
          <tbody><tr v-for="item in report?.outbox" :key="item.topic">
            <td v-if="item.topic.startsWith(qqTopicPrefix)">
              QQ 会话<small class="mono" translate="no">{{ item.topic }}</small>
            </td>
            <td v-else>{{ topics[item.topic] ?? item.topic }}</td>
            <td :class="{ pending: item.pending > 0 }">{{ number.format(item.pending) }}</td>
            <td class="date-cell">
              <time v-if="item.oldestPendingAt" :datetime="item.oldestPendingAt">{{ dateLabel(item.oldestPendingAt) }}</time>
              <span v-else class="muted">—</span>
            </td>
          </tr></tbody>
        </table>
        <template #footer>
          <ListState :loading="loading" :error="error" :empty="!report?.outbox.length" empty-text="暂无派发记录。" @retry="load" />
        </template>
      </RecordTable>
    </section>
  </section>
</template>

<style scoped>
.schedule-enabled {
  border-radius: 999px; padding: 5px 11px;
  background: var(--surface-hover); color: var(--muted); font-size: 12px; font-weight: 600;
}
.schedule-enabled.enabled { background: var(--success-surface); color: var(--success-ink); }
.schedule-overview { padding: 18px; margin-bottom: 22px; }
.schedule-states { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 10px; margin-top: 12px; }
.schedule-states > div {
  border-radius: var(--control-radius);
  padding: 12px 14px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
}
.schedule-states dt { color: var(--muted); font-size: 12px; }
.schedule-states dd { margin-top: 4px; font-size: 22px; font-weight: 650; line-height: 1.25; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.schedule-states .running { color: var(--info-ink); }
.schedule-states .success { color: var(--success-ink); }
.schedule-states .failed { color: var(--danger-ink); }
.schedule-queue-heading { margin-bottom: 10px; }
.schedule-table { min-width: 345px; }
.schedule-table td:first-child { overflow-wrap: anywhere; }
.schedule-table :is(th, td):nth-child(2) { width: 90px; text-align: right; font-variant-numeric: tabular-nums; }
.schedule-table :is(th, td):last-child { width: 190px; padding-inline-start: 24px; }
.schedule-table .pending { color: var(--warning-ink); font-weight: 650; }
.schedule-table tbody tr:last-child td { border-bottom: 0; }
@media (max-width: 960px) {
  .schedule-states { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}
@media (max-width: 460px) {
  .schedule-overview { padding: 12px; }
  .schedule-states { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .schedule-states > div { padding-inline: 9px; }
  .schedule-table :is(th, td):last-child { width: auto; padding-inline-start: 9px; }
}
</style>
