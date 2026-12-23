<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { RefreshCw, RotateCcw, Save } from 'lucide-vue-next';
import PageHeading from '../components/PageHeading.vue';
import Feedback from '../components/Feedback.vue';
import { errorMessage, payload } from '../api';
import { api } from '../session';

type EmailSkillSettings = {
  listLimit: number;
  batchReadLimit: number;
  maxTotalReadLimit: number;
  maxAttachmentMB: number;
  revision: number;
};

const path = '/v1/admin/email-skill-settings';
const saved = ref<EmailSkillSettings>();
const listLimit = ref(50);
const batchReadLimit = ref(10);
const maxTotalReadLimit = ref(50);
const maxAttachmentMB = ref(20);
const busy = ref(false);
const error = ref('');
const notice = ref('');

function applyValues(values: EmailSkillSettings) {
  listLimit.value = values.listLimit;
  batchReadLimit.value = values.batchReadLimit;
  maxTotalReadLimit.value = values.maxTotalReadLimit;
  maxAttachmentMB.value = values.maxAttachmentMB;
}

function resetDefaults() {
  listLimit.value = 50;
  batchReadLimit.value = 10;
  maxTotalReadLimit.value = 50;
  maxAttachmentMB.value = 20;
}

async function load() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await api<EmailSkillSettings>(path);
    saved.value = result;
    applyValues(result);
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}

async function save() {
  if (busy.value || !saved.value) return;
  if (maxTotalReadLimit.value < batchReadLimit.value) {
    error.value = '单轮分阶段总深读上限不能小于单阶段深读上限。';
    return;
  }
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await api<EmailSkillSettings>(
      path,
      payload('PUT', {
        listLimit: Number(listLimit.value),
        batchReadLimit: Number(batchReadLimit.value),
        maxTotalReadLimit: Number(maxTotalReadLimit.value),
        maxAttachmentMB: Number(maxAttachmentMB.value),
        revision: saved.value.revision,
      }),
    );
    saved.value = result;
    applyValues(result);
    notice.value = '邮箱管理技能上限设置已保存。';
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    busy.value = false;
  }
}

onMounted(() => void load());
</script>

<template>
  <section>
    <PageHeading title="邮箱技能上限" />
    <Feedback :error="error" :notice="notice" />
    <p v-if="!saved && busy" role="status">正在加载邮箱技能上限设置…</p>
    <button v-if="!saved && !busy" type="button" @click="load()">
      <RefreshCw :size="15" aria-hidden="true" />重新加载
    </button>

    <section v-if="saved" class="surface settings-panel" aria-label="邮箱技能上限设置">
      <p class="muted intro">
        「邮箱管理」为默认内置常驻技能（不可关闭）。以下参数控制邮件列表拉取、分阶段批量总结以及发信附件大小上限。
      </p>
      <form class="stack-form" @submit.prevent="save()">
        <label>
          单次邮件列表拉取上限（10–200 封）
          <input v-model.number="listLimit" type="number" name="listLimit" min="10" max="200" step="1" required :readonly="busy" />
        </label>

        <label>
          单阶段深读邮件数上限（1–30 封）
          <input v-model.number="batchReadLimit" type="number" name="batchReadLimit" min="1" max="30" step="1" required :readonly="busy" />
          <small class="muted">当待总结邮件数超过此值（如 20 封）时，系统自动按此批次大小分阶段读取并提炼阶段摘要后再汇总。</small>
        </label>

        <label>
          单轮分阶段总深读上限（不小于单阶段上限，最多 200 封）
          <input v-model.number="maxTotalReadLimit" type="number" name="maxTotalReadLimit" :min="batchReadLimit" max="200" step="1" required :readonly="busy" />
        </label>

        <label>
          单封发信挂载会话附件总大小上限（1–50 MiB）
          <input v-model.number="maxAttachmentMB" type="number" name="maxAttachmentMB" min="1" max="50" step="1" required :readonly="busy" />
        </label>

        <div class="form-actions">
          <button class="primary" :aria-disabled="busy">
            <Save :size="16" aria-hidden="true" />保存设置
          </button>
          <button type="button" :aria-disabled="busy" @click="resetDefaults()">
            <RotateCcw :size="15" aria-hidden="true" />填入推荐默认值
          </button>
          <button type="button" :aria-disabled="busy" @click="load()">
            <RefreshCw :size="15" aria-hidden="true" />重新加载
          </button>
        </div>
      </form>
    </section>
  </section>
</template>

<style scoped>
.settings-panel { max-inline-size: 42rem; }
.intro { margin-block: 0 14px; }
label small { display: block; margin-top: 4px; font-weight: 400; }
</style>
