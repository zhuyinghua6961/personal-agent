<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Save, Send } from 'lucide-vue-next';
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
const busy = ref(false);
const loaded = ref(false);
const error = ref('');
const notice = ref('');

function adopt(result: MailSettings) {
  if (result.settings.host) settings.value = result.settings;
  hasPassword.value = result.hasPassword;
  password.value = '';
  loaded.value = true;
}
async function run(work: () => Promise<void>) {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    await work();
  } catch (failure) {
    error.value = failure instanceof ApiError && failure.code === 'INVALID_REQUEST' ? failure.message : errorMessage(failure);
  } finally {
    busy.value = false;
  }
}
const load = () => run(async () => adopt(await api<MailSettings>(path)));
const save = () => run(async () => {
  adopt(await api<MailSettings>(path, payload('PUT', { ...settings.value, password: password.value })));
  notice.value = '发件邮箱已保存。';
});
const test = () => run(async () => {
  await api(path + '/test', payload('POST', { email: email.value }));
  notice.value = '测试邮件已发送。';
});
onMounted(load);
</script>

<template>
  <section>
    <header class="page-heading"><h1>发件邮箱</h1></header>
    <Feedback :error="error" :notice="notice" />
    <button v-if="!loaded && !busy" @click="load">重新加载</button>
    <div v-if="loaded" class="mail-settings">
      <form class="stack-form" @submit.prevent="save">
        <label>SMTP 主机<input v-model.trim="settings.host" required maxlength="253" /></label>
        <label>端口<input v-model.number="settings.port" type="number" required min="1" max="65535" /></label>
        <label>加密方式<select v-model="settings.encryption">
          <option value="starttls">STARTTLS</option><option value="tls">TLS</option><option value="none">无加密</option>
        </select></label>
        <label>SMTP 用户名<input v-model.trim="settings.username" maxlength="254" autocomplete="off" /></label>
        <label>SMTP 密码
          <input v-model="password" type="password" maxlength="4096" autocomplete="new-password"
            :placeholder="hasPassword ? '已配置，输入新密码以更新' : '未配置'" />
        </label>
        <label>发件地址<input v-model.trim="settings.from" type="email" required maxlength="254" /></label>
        <div class="form-actions"><button class="primary" :disabled="busy"><Save :size="16" />保存设置</button></div>
      </form>
      <form class="stack-form mail-test" @submit.prevent="test">
        <label>测试收件邮箱<input v-model.trim="email" type="email" required maxlength="254" /></label>
        <div class="form-actions"><button :disabled="busy"><Send :size="16" />发送测试邮件</button></div>
      </form>
    </div>
  </section>
</template>

<style scoped>
.mail-settings { max-width: 540px; }
.mail-test { margin-top: 24px; padding-top: 20px; border-top: 1px solid var(--line, #ddd); }
</style>
