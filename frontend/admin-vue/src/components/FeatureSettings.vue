<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import { ApiError, errorMessage, payload } from '../api';
import { api, refreshIdentity } from '../session';
import Feedback from './Feedback.vue';
import Modal from './Modal.vue';

type Key = 'scheduled_tasks' | 'scheduled_task_email' | 'chat_follow_ups' | 'document_exports' | 'table_transform' | 'account_self_service';
type Setting = {
  key: Key; enabled: boolean; revision: number; availability: 'available' | 'partial' | 'unavailable' | 'unknown';
  effective: boolean; reasonCodes: string[]; formats?: string[];
};
const props = defineProps<{ features: Key[] }>();
const emit = defineEmits<{ changed: [] }>();
const labels: Record<Key, string> = {
  scheduled_tasks: '定时任务', scheduled_task_email: '定时任务邮件通知', chat_follow_ups: '聊天推荐追问',
  document_exports: '聊天文件导出', table_transform: '表格模板转换', account_self_service: '账号自助服务',
};
const reasons: Record<string, string> = {
  RABBITMQ_REQUIRED: '需要启用 RabbitMQ 调度。', SCHEDULED_TASKS_REQUIRED: '请先开启定时任务。',
  SCHEDULER_NOT_READY: '定时任务的 Publisher 或消费者尚未就绪。',
  CONVERSATION_WORKER_REQUIRED: '会话 Worker 尚未就绪。',
  SMTP_REQUIRED: '请先在发件邮箱中配置 SMTP。', MAIL_INFRASTRUCTURE_REQUIRED: '需要部署邮件基础能力。',
  TABLE_WORKER_REQUIRED: '需要部署并启动表格 Worker。', DOCUMENT_RENDERER_REQUIRED: 'Word 和 PDF 需要文档渲染器。',
};
const confirmations: Partial<Record<Key, [string, string]>> = {
  scheduled_tasks: ['之后的定时任务和手动执行将暂停。已开始的任务继续收尾。', '恢复扫描到期任务，并执行仍在有效期内的待处理任务。'],
  scheduled_task_email: ['暂停新的邮件投递。已经授权提交给 SMTP 的邮件继续写回结果。', '恢复邮件投递，并重新检查尚未过期的待发送记录。'],
  account_self_service: ['用户将无法自助注册、找回或修改密码。切换前的验证码将失效。', '开放自助注册、找回和修改密码。'],
};
const items = ref<Setting[]>([]);
const pending = ref<{ key: Key; enabled: boolean; revision: number }>();
const loading = ref(false);
const busy = ref(false);
const error = ref('');
const dialogError = ref('');
const notice = ref('');
const controller = new AbortController();
const displayed = computed(() => props.features.flatMap((key) => items.value.filter((item) => item.key === key)));
const current = computed(() => items.value.find((item) => item.key === pending.value?.key));
const path = '/v1/admin/feature-settings';

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const result = await api<{ settings: Setting[] }>(path, { signal: controller.signal });
    items.value = result.settings;
    return true;
  } catch (failure) {
    if (!controller.signal.aborted) error.value = errorMessage(failure);
    return false;
  } finally {
    loading.value = false;
  }
}
async function confirm() {
  if (busy.value || !pending.value) return;
  const change = pending.value;
  busy.value = true;
  dialogError.value = '';
  try {
    const updated = await api<Setting>(path + '/' + change.key, {
      ...payload('PUT', { enabled: change.enabled, expectedRevision: change.revision }), signal: controller.signal,
    });
    items.value = items.value.map((item) => item.key === updated.key ? updated : item);
    notice.value = labels[updated.key] + (updated.enabled ? '已设置为启用。' : '已关闭。');
    busy.value = false;
    await nextTick();
    pending.value = undefined;
    emit('changed');
    if (updated.key === 'account_self_service') void refreshIdentity().catch(() => undefined);
    void load();
  } catch (failure) {
    if (controller.signal.aborted) return;
    dialogError.value = errorMessage(failure);
    if (failure instanceof ApiError && failure.code === 'REVISION_CONFLICT' && await load() && current.value) {
      pending.value = { ...change, revision: current.value.revision };
    }
  } finally {
    busy.value = false;
  }
}
void load();
onBeforeUnmount(() => controller.abort());
</script>

<template>
  <section class="surface settings-panel" aria-label="功能开关" :aria-busy="loading || undefined">
    <h2>功能开关</h2>
    <Feedback :error="error" :notice="notice" />
    <p v-if="loading && !displayed.length" role="status">正在加载功能设置…</p>
    <button v-if="error" type="button" :disabled="loading" @click="load">重新加载</button>
    <ul v-if="displayed.length" class="feature-settings">
      <li v-for="item in displayed" :key="item.key">
        <div>
          <strong>{{ labels[item.key] }}</strong>
          <p class="muted">{{ item.effective ? (item.availability === 'partial' ? '部分可用' : '已生效') : item.enabled ? '已设置启用，当前不可用' : '已关闭' }}</p>
          <p v-if="!item.revision" class="muted">部署尚未接管，当前使用部署配置。</p>
          <p v-for="reason in item.reasonCodes" :key="reason" class="muted">{{ reasons[reason] ?? '所需服务暂未就绪。' }}</p>
        </div>
        <button type="button" role="switch" :aria-label="labels[item.key]" :aria-checked="item.enabled"
          :disabled="busy || !item.revision || (!item.enabled && ['unavailable', 'unknown'].includes(item.availability))"
          @click="dialogError = ''; pending = { key: item.key, enabled: !item.enabled, revision: item.revision }">
          {{ item.enabled ? '已启用' : '已关闭' }}
        </button>
      </li>
    </ul>
    <Modal v-if="pending" :title="(pending.enabled ? '启用' : '关闭') + labels[pending.key]" :busy="busy" @close="pending = undefined">
      <p>{{ confirmations[pending.key]?.[pending.enabled ? 1 : 0] ??
        (pending.enabled ? '之后的新请求可使用此功能。' : '关闭后停止接受新请求，已有结果仍可查看。') }}</p>
      <Feedback :error="dialogError" />
      <template #footer>
        <button type="button" data-initial-focus :disabled="busy" @click="pending = undefined">取消</button>
        <button type="button" class="primary" :disabled="busy || !current || (pending.enabled && ['unavailable', 'unknown'].includes(current.availability))"
          @click="confirm">{{ busy ? '保存中…' : '确认' }}</button>
      </template>
    </Modal>
  </section>
</template>

<style scoped>
.feature-settings { display: grid; padding: 0; margin: 0; list-style: none; }
.feature-settings li { display: flex; justify-content: space-between; align-items: start; gap: 16px; padding: 12px 0; }
.feature-settings li > div { min-width: 0; }
.feature-settings p { margin: 4px 0 0; }
.feature-settings button { flex: 0 0 auto; }
</style>
