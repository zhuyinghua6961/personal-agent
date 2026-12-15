<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { ArrowLeft, Check, Eye, EyeOff, Mail } from 'lucide-vue-next';
import Feedback from './Feedback.vue';
import { expireSession, returnAfterPasswordChange } from '../session';

defineEmits<{ close: [] }>();
const email = ref('');
const code = ref('');
const password = ref('');
const visible = ref(false);
const error = ref('');
const notice = ref('');
const busy = ref(false);
const remaining = ref(0);
let ticker: ReturnType<typeof setInterval>;
const root = '/v1/account/change/';

async function request(path: string, body?: object) {
  const response = await fetch(root + path, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  } : undefined);
  const result = await response.json().catch(() => ({}));
  if (response.status === 401) expireSession();
  if (response.status === 429 && path === 'code') remaining.value = Number(response.headers.get('Retry-After')) || 60;
  if (!response.ok) throw new Error(result.error?.message || '操作失败，请重试。');
  return result;
}

onMounted(async () => {
  ticker = setInterval(() => { if (remaining.value) remaining.value--; }, 1000);
  try { email.value = (await request('email')).email; }
  catch (failure) { error.value = (failure as Error).message; }
});
onUnmounted(() => clearInterval(ticker));

async function submit(send: boolean) {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    if (send) {
      remaining.value = (await request('code', {})).retryAfter;
      notice.value = '邮箱验证码已发送。';
    } else {
      await request('confirm', { code: code.value, password: password.value });
      returnAfterPasswordChange();
    }
  } catch (failure) {
    error.value = (failure as Error).message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="admin-account-form surface settings-panel">
    <header class="page-heading"><h1 tabindex="-1">修改密码</h1></header>
    <form class="stack-form" @submit.prevent="submit(false)">
      <label>已验证邮箱<input :value="email" name="email" type="email" autocomplete="email" readonly /></label>
      <div class="account-code-row">
        <label>邮箱验证码<input v-model="code" name="code" spellcheck="false" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}"
          maxlength="6" required /></label>
        <button type="button" :disabled="busy || !email || remaining > 0" @click="submit(true)">
          <Mail :size="15" aria-hidden="true" />
          {{ remaining ? `重新发送（${remaining} 秒）` : '发送验证码' }}
        </button>
      </div>
      <div class="stack-field">
        <label for="admin-new-password">新密码</label>
        <div class="password-control">
          <input id="admin-new-password" v-model="password" name="password" :type="visible ? 'text' : 'password'" autocomplete="new-password" minlength="12" maxlength="128"
            aria-describedby="admin-password-length" spellcheck="false" required />
          <button type="button" class="icon-button" :aria-label="visible ? '隐藏新密码' : '显示新密码'"
            aria-controls="admin-new-password" @click="visible = !visible">
            <EyeOff v-if="visible" :size="17" aria-hidden="true" /><Eye v-else :size="17" aria-hidden="true" />
          </button>
        </div>
      </div>
      <small id="admin-password-length" class="muted">密码长度为 12–128 个字符。</small>
      <Feedback :error="error" :notice="notice" />
      <div class="form-actions separated">
        <button type="button" @click="$emit('close')"><ArrowLeft :size="16" aria-hidden="true" />返回</button>
        <button class="primary" :disabled="busy || !email"><Check :size="15" aria-hidden="true" />更新密码</button>
      </div>
    </form>
  </section>
</template>
