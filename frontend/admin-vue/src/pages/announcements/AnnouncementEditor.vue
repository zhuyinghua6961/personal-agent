<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { Eye, Pencil, RotateCcw, Save, Send } from 'lucide-vue-next';
import Feedback from '../../components/Feedback.vue';
import Modal from '../../components/Modal.vue';
import type { Announcement } from './contracts';

const props = defineProps<{ item?: Announcement; busy: boolean; error: string; notice: string }>();
const emit = defineEmits<{
  close: [];
  update: [suffix: string, method: 'POST' | 'PATCH', input: object, message: string];
}>();
const title = ref(props.item?.title ?? '');
const body = ref(props.item?.body ?? '');
const preview = ref(false);
const mode = ref<'now' | 'schedule'>('now');
const start = ref('');
const end = ref('');
const reason = ref('');
const dateError = ref('');
const formId = useId();
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const dirty = computed(() => title.value.trim() !== props.item?.title || body.value !== props.item?.body);
const heading = computed(() => !props.item ? '新建公告' : props.item.status === 'draft' ? '编辑草稿' : '撤回公告');
const path = props.item ? '/' + encodeURIComponent(props.item.id) : '';

function save() {
  if (!title.value.trim() || !body.value.trim() || !dirty.value) return;
  const text = { title: title.value.trim(), body: body.value };
  if (props.item) emit('update', path, 'PATCH', { ...text, revision: props.item.revision }, '草稿已保存。');
  else emit('update', '', 'POST', text, '草稿已创建。');
}

function publish() {
  if (!props.item || dirty.value) return;
  const scheduled = mode.value === 'schedule';
  const startsAt = scheduled ? new Date(start.value) : new Date();
  const endsAt = end.value ? new Date(end.value) : undefined;
  if (!Number.isFinite(startsAt.getTime()) || (endsAt && !Number.isFinite(endsAt.getTime()))) {
    dateError.value = '请输入有效的日期和时间。';
    return;
  }
  if (endsAt && endsAt <= startsAt) {
    dateError.value = '到期时间须晚于生效时间。';
    return;
  }
  dateError.value = '';
  emit('update', path + '/publish', 'POST', {
    revision: props.item.revision,
    ...(scheduled && { startsAt: startsAt.toISOString() }),
    ...(endsAt && { endsAt: endsAt.toISOString() }),
  }, scheduled ? '公告已安排发布。' : '公告已发布。');
}

function withdraw() {
  if (props.item && reason.value.trim()) emit('update', path + '/withdraw', 'POST',
    { revision: props.item.revision, reason: reason.value.trim() }, '公告已撤回。');
}
</script>

<template>
  <Modal :title="heading" :busy="busy" drawer @close="emit('close')">
    <Feedback :error="error" :notice="notice" />
    <template v-if="!item || item.status === 'draft'">
      <div class="segmented" aria-label="草稿视图">
        <button type="button" :aria-pressed="!preview" @click="preview = false"><Pencil :size="15" />编辑</button>
        <button type="button" :aria-pressed="preview" @click="preview = true"><Eye :size="16" />预览</button>
      </div>
      <article v-if="preview" class="draft-preview">
        <h3>{{ title.trim() || '无标题' }}</h3><div class="announcement-body">{{ body || '暂无正文' }}</div>
      </article>
      <form v-else :id="formId + '-save'" class="stack-form" @submit.prevent="save">
        <label>标题<input v-model="title" required maxlength="200" :disabled="busy" /></label>
        <label>正文<textarea v-model="body" required maxlength="20000" rows="6" :disabled="busy" /></label>
      </form>
      <form v-if="item" :id="formId + '-publish'" class="stack-form separated" @submit.prevent="publish" @input="dateError = ''">
        <h3>发布设置</h3>
        <label>生效方式<select v-model="mode" :disabled="busy"><option value="now">立即发布</option><option value="schedule">定时发布</option></select></label>
        <div class="form-grid">
          <label v-if="mode === 'schedule'">生效时间<input v-model="start" type="datetime-local" required :disabled="busy" /></label>
          <label>到期时间（可选）<input v-model="end" type="datetime-local" :disabled="busy" /></label>
        </div>
        <small class="muted">设备时区 {{ timezone }}</small>
        <Feedback :error="dateError" />
      </form>
    </template>
    <form v-else-if="item.status === 'published'" :id="formId + '-withdraw'" class="stack-form" @submit.prevent="withdraw">
      <p class="muted">{{ item.title }}</p>
      <label>撤回原因<textarea v-model="reason" required maxlength="500" rows="3" :disabled="busy" /></label>
    </form>
    <template #footer>
      <div v-if="!item || item.status === 'draft'" class="form-actions">
        <button v-if="!preview" :form="formId + '-save'" :class="{ primary: !item }"
          :disabled="busy || !dirty || !title.trim() || !body.trim()"><Save :size="16" />保存草稿</button>
        <template v-if="item">
          <small v-if="dirty" class="muted">请先保存正文修改。</small>
          <button class="primary" :form="formId + '-publish'" :disabled="busy || dirty">
            <Send :size="16" />{{ mode === 'schedule' ? '安排发布' : '立即发布' }}
          </button>
        </template>
      </div>
      <div v-else-if="item.status === 'published'" class="form-actions">
        <button type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button class="danger" :form="formId + '-withdraw'" :disabled="busy || !reason.trim()"><RotateCcw :size="15" aria-hidden="true" />确认撤回</button>
      </div>
    </template>
  </Modal>
</template>
