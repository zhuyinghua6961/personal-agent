<script setup lang="ts">
import RecordTable from '../components/RecordTable.vue';
import FilterToolbar from '../components/FilterToolbar.vue';
import PageHeading from '../components/PageHeading.vue';
import { ref, shallowRef } from 'vue';
import { Search } from 'lucide-vue-next';
import { dateLabel } from '../api';
import { usePage } from '../paging';
import Feedback from '../components/Feedback.vue';
import ListState from '../components/ListState.vue';
import Pager from '../components/Pager.vue';
import SidePanel from '../components/SidePanel.vue';
import { roleLabels, statusLabels } from './accounts/contracts';

const actions: Record<string, string> = {
  'agent.capacity.settings': '调整子 Agent 上限',
  'conversation_trace.list': '查询对话轨迹', 'conversation_trace.read': '查看轮次轨迹',
  'account.update': '账号变更', 'account.invite': '创建邀请', 'model_config.publish': '发布模型配置',
  'account.invitation.cancelled': '取消待发送邀请', 'account.smtp.update': '更新发件邮箱', 'account.smtp.test': '测试发件邮箱',
  'model_config.rollback': '回滚模型配置', 'model_config.test': '测试模型',
  'model_config.credential_update': '更新模型密钥', 'announcement.publish': '发布公告', 'announcement.withdraw': '撤回公告',
  'billing.wallet.adjust': '钱包调账', 'billing.redemption.create': '生成兑换码', 'billing.redemption.disable': '停用兑换码',
  'requirement.create': '新建需求', 'requirement.edit': '编辑需求', 'requirement.complete': '标记需求完成', 'requirement.import': '导入路线图候选',
};
const fieldLabels: Record<string, string> = {
  role: '角色', status: '状态', versionId: '新版本', previousVersionId: '原版本', targetVersionId: '回滚目标版本',
  providerId: '供应商 ID', modelId: '模型 ID', latencyMs: '耗时', errorCode: '错误码',
  hasApiKey: '密钥状态', startsAt: '生效时间', endsAt: '到期时间',
  hasPassword: 'SMTP 密码状态', from: '原状态', to: '新状态',
  type: '调账类型', amount: '金额', entryId: '流水 ID', quantity: '生成数量', codeIds: '兑换码 ID', disabled: '停用数量',
};
interface AuditEvent {
  id: string; createdAt: string; actorId: string; action: string; targetId: string;
  result: 'success' | 'failure'; requestId: string; changes: Record<string, unknown>; reason: string | null;
}

const form = ref({ actorId: '', action: '', targetId: '', from: '', to: '' });
const filterError = ref('');
const endDate = ref<HTMLInputElement>();
const selected = shallowRef<AuditEvent>();
const { items, loading, error, number, hasPrevious, hasNext, previous, next, refresh, reset } =
  usePage<AuditEvent>('/v1/admin/audit-events');

function filter() {
  const params = new URLSearchParams();
  for (const [key, raw] of Object.entries(form.value)) {
    const value = raw.trim();
    if (!value) continue;
    if (key === 'from' || key === 'to') {
      const date = new Date(value);
      if (!Number.isFinite(date.getTime())) {
        filterError.value = '请输入有效的日期和时间。';
        return;
      }
      params.set(key, date.toISOString());
    } else params.set(key, value);
  }
  const from = params.get('from');
  const to = params.get('to');
  if (from && to && from >= to) {
    filterError.value = '结束时间须晚于开始时间。';
    endDate.value?.focus();
    return;
  }
  filterError.value = '';
  selected.value = undefined;
  reset(params.toString());
}

function formatChange(key: string, value: unknown): string {
  if (value == null) return '—';
  if (typeof value === 'object' && 'before' in value && 'after' in value) {
    return formatChange(key, value.before) + ' → ' + formatChange(key, value.after);
  }
  if (key === 'role' && typeof value === 'string' && Object.hasOwn(roleLabels, value)) return roleLabels[value as keyof typeof roleLabels];
  if (key === 'status' && typeof value === 'string' && Object.hasOwn(statusLabels, value)) return statusLabels[value as keyof typeof statusLabels];
  if ((key === 'startsAt' || key === 'endsAt') && typeof value === 'string') return dateLabel(value);
  if (key === 'hasApiKey') return value ? '已配置' : '未配置';
  if (key === 'latencyMs') return value + ' 毫秒';
  return typeof value === 'string' ? value : JSON.stringify(value);
}
</script>

<template>
  <section>
    <PageHeading title="操作日志" />
    <div class="split-page audit-layout" :class="{ 'with-side': selected }">
      <div class="split-main">
        <FilterToolbar collapsible>
          <form class="filters audit-filters surface" autocomplete="off" @submit.prevent="filter">
            <label>操作者<input v-model="form.actorId" name="actorId" spellcheck="false" maxlength="1024" placeholder="操作者 ID" /></label>
            <label>操作类型<select v-model="form.action" name="action"><option value="">全部操作</option>
              <option v-for="(label, value) in actions" :key="value" :value="value">{{ label }}</option>
            </select></label>
            <label>目标<input v-model="form.targetId" name="targetId" spellcheck="false" maxlength="1024" placeholder="目标 ID" /></label>
            <label>开始时间<input v-model="form.from" name="from" type="datetime-local" /></label>
            <label>结束时间<input ref="endDate" v-model="form.to" name="to" type="datetime-local"
              :aria-invalid="Boolean(filterError)" :aria-describedby="filterError ? 'audit-filter-error' : undefined" /></label>
            <button class="primary" type="submit"><Search :size="16" aria-hidden="true" />查询</button>
            <Feedback id="audit-filter-error" :error="filterError" />
          </form>
        </FilterToolbar>
        <RecordTable label="操作日志列表" :loading="loading" sticky-actions>
            <table class="audit-table">
              <thead><tr><th scope="col">时间</th><th scope="col">操作者</th><th scope="col">操作</th><th scope="col">目标</th><th scope="col">结果</th><th scope="col">详情</th></tr></thead>
              <tbody>
                <tr v-for="item in items" :key="item.id" :class="{ selected: selected?.id === item.id }">
                  <td class="date-cell">{{ dateLabel(item.createdAt) }}</td><td>{{ item.actorId }}</td>
                  <td>{{ actions[item.action] ?? item.action }}</td><td class="audit-target" :title="item.targetId">{{ item.targetId }}</td>
                  <td><span class="badge state-dot" :class="item.result === 'success' ? 'green' : 'red'">{{ item.result === 'success' ? '成功' : '失败' }}</span></td>
                  <td><button class="text-button link" @click="selected = item">查看</button></td>
                </tr>
              </tbody>
            </table>
          <template #footer>
            <ListState :loading="loading" :error="error" :empty="!items.length" empty-text="没有匹配的操作日志" @retry="refresh" />
            <Pager :number="number" :has-previous="hasPrevious" :has-next="hasNext" :loading="loading" @previous="previous" @next="next" />
          </template>
        </RecordTable>
      </div>
      <SidePanel v-if="selected" title="操作详情" @close="selected = undefined">
        <div class="audit-detail">
          <div><h3>操作时间</h3><div class="detail-field">{{ dateLabel(selected.createdAt) }}</div></div>
          <div><h3>请求 ID</h3><div class="detail-field mono">{{ selected.requestId }}</div></div>
          <div><h3>变更摘要</h3>
            <dl v-if="Object.keys(selected.changes).length" class="detail-field metadata">
              <template v-for="(value, key) in selected.changes" :key="key">
                <dt>{{ fieldLabels[key] ?? key }}</dt><dd>{{ formatChange(key, value) }}</dd>
              </template>
            </dl>
            <div v-else class="detail-field muted">无字段变更记录</div>
          </div>
          <div v-if="selected.reason"><h3>操作原因</h3><div class="detail-field">{{ selected.reason }}</div></div>
          <div><h3>目标 ID</h3><div class="detail-field mono">{{ selected.targetId }}</div></div>
        </div>
      </SidePanel>
    </div>
  </section>
</template>
