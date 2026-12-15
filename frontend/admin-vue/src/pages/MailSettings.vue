<script setup lang="ts">
import PageHeading from '../components/PageHeading.vue';
import { computed, onMounted, ref } from 'vue';
import { RefreshCw, Save, Send } from 'lucide-vue-next';
import { ApiError, errorMessage, payload } from '../api';
import { api } from '../session';
import Feedback from '../components/Feedback.vue';

type Settings = { host: string; port: number; encryption: string; username: string; from: string };
type MailSettings = { settings: Settings; hasPassword: boolean };
const path = '/v1/admin/mail-settings';
const settings = ref<Settings>({ host: '', port: 587, encryption: 'starttls', username: '', from: '' });
const hasPassword = ref(false);
const password = ref('');
const email = ref('');
const working = ref<'load' | 'save' | 'test'>();
const busy = computed(() => !!working.value);
const loaded = ref(false);
const error = ref('');
const notice = ref('');

function adopt(result: MailSettings) {
  if (result.settings.host) settings.value = result.settings;
  hasPassword.value = result.hasPassword;
  password.value = '';
  loaded.value = true;
}
async function run(action: NonNullable<typeof working.value>, work: () => Promise<void>) {
  if (busy.value) return;
  working.value = action;
  error.value = '';
  notice.value = '';
  try {
    await work();
  } catch (failure) {
    error.value = failure instanceof ApiError && failure.code === 'INVALID_REQUEST' ? failure.message : errorMessage(failure);
  } finally {
    working.value = undefined;
  }
}
const load = () => run('load', async () => adopt(await api<MailSettings>(path)));
const save = () => run('save', async () => {
  adopt(await api<MailSettings>(path, payload('PUT', { ...settings.value, password: password.value })));
  notice.value = '发件邮箱已保存。';
});
const test = () => run('test', async () => {
  await api(path + '/test', payload('POST', { email: email.value }));
  notice.value = '测试邮件已发送。';
});
onMounted(load);
</script>

<template>
  <section>
    <PageHeading title="发件邮箱" />
    <Feedback :error="error" :notice="notice" />
    <p v-if="!loaded && busy" role="status" class="list-state">正在加载发件邮箱…</p>
    <button v-if="!loaded && !busy" type="button" @click="load"><RefreshCw :size="15" aria-hidden="true" />重新加载</button>
    <div v-if="loaded" class="mail-settings">
      <section class="surface settings-panel" aria-labelledby="smtp-heading">
        <h2 id="smtp-heading">SMTP 连接</h2>
        <form class="stack-form" autocomplete="off" @submit.prevent="save">
          <label>SMTP 主机<input v-model.trim="settings.host" name="host" required maxlength="253" spellcheck="false" /></label>
          <div class="form-grid">
            <label>端口<input v-model.number="settings.port" name="port" type="number" required min="1" max="65535" /></label>
            <label>加密方式<select v-model="settings.encryption" name="encryption">
              <option value="starttls">STARTTLS</option><option value="tls">TLS</option><option value="none">无加密</option>
            </select></label>
          </div>
          <label>SMTP 用户名<input v-model.trim="settings.username" name="username" maxlength="254" spellcheck="false" /></label>
          <label>SMTP 密码
            <input v-model="password" name="password" type="password" maxlength="4096" autocomplete="new-password"
              :aria-describedby="hasPassword ? 'mail-secret-hint' : undefined" />
          </label>
          <small v-if="hasPassword" id="mail-secret-hint" class="muted">留空以保留当前授权码。</small>
          <label>发件地址<input v-model.trim="settings.from" name="from" type="email" required maxlength="254" spellcheck="false" /></label>
          <div class="form-actions"><button class="primary" :disabled="busy"><Save :size="16" aria-hidden="true" />{{ working === 'save' ? '正在保存…' : '保存设置' }}</button></div>
        </form>
      </section>
      <section class="surface settings-panel" aria-labelledby="mail-test-heading">
        <h2 id="mail-test-heading">验证发件</h2>
        <form class="stack-form" @submit.prevent="test">
          <label>测试收件邮箱<input v-model.trim="email" name="email" type="email" autocomplete="email" required maxlength="254" spellcheck="false" /></label>
          <div class="form-actions"><button :disabled="busy"><Send :size="16" aria-hidden="true" />{{ working === 'test' ? '正在发送…' : '发送测试邮件' }}</button></div>
        </form>
      </section>
    </div>
  </section>
</template>
