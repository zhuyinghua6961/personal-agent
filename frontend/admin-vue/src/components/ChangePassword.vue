<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import Feedback from './Feedback.vue';
import { expireSession, returnAfterPasswordChange } from '../session';

defineEmits<{ close: [] }>();
const email = ref('');
const code = ref('');
const password = ref('');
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
  const result = await response.json();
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
  <section class="admin-account-form">
    <header class="page-heading"><h1>修改密码</h1></header>
    <form class="stack-form" @submit.prevent="submit(false)">
      <label>已验证邮箱<input :value="email" type="email" readonly /></label>
      <div class="account-code-row">
        <label>邮箱验证码<input v-model="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}"
          maxlength="6" required /></label>
        <button type="button" :disabled="busy || !email || remaining > 0" @click="submit(true)">
          {{ remaining ? `重新发送（${remaining} 秒）` : '发送验证码' }}
        </button>
      </div>
      <label>新密码<input v-model="password" type="password" autocomplete="new-password" minlength="12" maxlength="128"
        aria-describedby="admin-password-length" required /></label>
      <small id="admin-password-length" class="muted">密码长度为 12–128 个字符。</small>
      <Feedback :error="error" :notice="notice" />
      <div class="form-actions separated">
        <button type="button" @click="$emit('close')">返回</button>
        <button class="primary" :disabled="busy || !email">更新密码</button>
      </div>
    </form>
  </section>
</template>
