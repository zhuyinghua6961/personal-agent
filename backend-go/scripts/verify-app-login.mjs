import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, fixtureCode, login, redis, sessionKey, setChallengeAnswer } from './app-login-fixture.mjs';
import { localConfig, localPassword } from './local-config.mjs';

const target = localConfig('auth-test');
const { user, admin, mail } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = () => browser.newContext({ ignoreHTTPSErrors: true });
const post = (context, origin, path, data, status = 200, headers) =>
  api(context, origin, path, { method: 'POST', data, status, headers });
const me = (context, status = 200) => api(context, user, '/v1/me', { status });
const activity = (context, status = 204) => post(context, user, '/v1/session/activity', undefined, status);
const getCode = async (email, subject) => {
  for (let i = 0; i < 30; i++) {
    const { messages } = await (await fetch(mail + '/api/v1/messages')).json();
    const found = messages.find((item) => item.Subject.includes(subject) && item.To.some(({ Address }) => Address === email));
    if (found) {
      const message = await (await fetch(mail + '/api/v1/message/' + found.ID)).json();
      return message.Text.match(/\b[0-9]{6}\b/)[0];
    }
    await sleep(100);
  }
  throw new Error('Expected email was not received');
};

try {
  clearLoginLimits(target);
  const a = await device(), b = await device(), control = await device();
  const aPage = await a.newPage();
  await login(aPage, target, 'user');
  await login(await b.newPage(), target, 'user');
  const [aCookie] = await a.cookies(user);
  const [bCookie] = await b.cookies(user);
  assert.equal(aCookie.name, '__Host-personal_agent');
  assert.ok(aCookie.httpOnly && aCookie.secure && aCookie.sameSite === 'Lax');
  assert.equal(aCookie.domain, '127.0.0.1');
  assert.notEqual(aCookie.value, bCookie.value);
  await me(a);
  await aPage.getByRole('button', { name: '账号菜单' }).click();
  await aPage.getByRole('button', { name: '退出登录' }).click();
  await aPage.getByLabel('用户名').waitFor();
  await me(a, 401);
  await me(b);
  assert.equal(redis(target, 'EXISTS', sessionKey(aCookie.value)), '0');
  await post(b, user, '/v1/session/logout', undefined, 403, { Origin: 'https://untrusted.example.test' });
  await me(b);
  await api(b, admin, '/v1/admin/me', { status: 403 });
  console.log('Passed independent devices, single-device logout, Cookie attributes and origin isolation');

  const challenge = async (previousId) => {
    const { id, image } = await (await post(control, user, '/v1/session/challenge', { previousId })).json();
    assert.match(image, /^data:image\/png;base64,/);
    setChallengeAnswer(target, id);
    return id;
  };
  const submit = (id, code, status, username = 'user', password = localPassword) =>
    post(control, user, '/v1/session/login', { challengeId: id, code, username, password, adminPath: '/admin/models' }, status);
  const stale = await challenge();
  const current = await challenge(stale);
  for (let i = 0; i < 3; i++) await submit(current, '000000', 400);
  await submit(current, fixtureCode, 400);
  await submit(stale, fixtureCode, 400);
  const fresh = await challenge();
  await submit(fresh, fixtureCode, 200);
  await submit(fresh, fixtureCode, 400);
  const badPassword = await challenge();
  await submit(badPassword, fixtureCode, 401, 'user', 'incorrect password');
  await submit(badPassword, fixtureCode, 400);
  const result = await (await submit(await challenge(), fixtureCode, 200, 'owner')).json();
  assert.deepEqual(result, { path: '/admin/models' });
  await api(control, admin, '/v1/admin/me');
  const targetPath = await (await api(control, user, '/v1/session/destination?adminPath=%2F%2Fevil.example')).json();
  assert.deepEqual(targetPath, { path: '/admin/accounts' });
  await login(await (await device()).newPage(), target, 'operator', { entry: '/models', destination: '/models' });
  console.log('Passed CAPTCHA refresh, attempt cap, incorrect password, replay and same-origin owner/operator routing');

  const expiringDevice = await device();
  await login(await expiringDevice.newPage(), target, 'user');
  const [sliding] = await expiringDevice.cookies(user);
  const key = sessionKey(sliding.value);
  await sleep(2400);
  const beforePoll = Number(redis(target, 'PTTL', key));
  await me(expiringDevice);
  await api(expiringDevice, user, '/v1/conversations');
  const streamPage = await expiringDevice.newPage();
  const streamReady = streamPage.waitForResponse((response) => new URL(response.url()).pathname === '/v1/events');
  await streamPage.goto(user);
  assert.equal((await streamReady).status(), 200);
  await sleep(500);
  assert.ok(Number(redis(target, 'PTTL', key)) < beforePoll, 'page loads and SSE must not renew');
  const touch = streamPage.waitForResponse((response) => new URL(response.url()).pathname === '/v1/session/activity');
  await streamPage.keyboard.press('Shift');
  assert.equal((await touch).status(), 204);
  assert.ok(Number(redis(target, 'PTTL', key)) > beforePoll, 'activity must renew');
  for (let i = 0; i < 6; i++) {
    await sleep(2800);
    await activity(expiringDevice);
  }
  const absolute = JSON.parse(redis(target, 'GET', key)).deadline;
  assert.ok(Number(redis(target, 'PTTL', key)) <= absolute - Date.now() + 200);
  await sleep(Math.max(0, absolute - Date.now() + 250));
  await me(expiringDevice, 401);
  await login(await expiringDevice.newPage(), target, 'user');
  await sleep(6300);
  await me(expiringDevice, 401);
  await expiringDevice.close();

  await me(b, 401);
  console.log('Passed active sliding expiry, idle expiry, hard expiry and passive requests');

  const owner = await device();
  await login(await owner.newPage(), target, 'owner', { entry: '/accounts', destination: '/accounts' });
  const mailSettings = { host: '127.0.0.1', port: target.ports.smtp, encryption: 'starttls', username: 'local-mail', from: 'agent@example.test' };
  const saveMail = (data, status = 200) => api(owner, admin, '/v1/admin/mail-settings', { method: 'PUT', data, status });
  await saveMail({ ...mailSettings, password: 'local-smtp-secret' });
  const transport = await (await saveMail({ ...mailSettings, port: target.ports.smtp + 1, encryption: 'tls' })).json();
  assert.equal(transport.hasPassword, true);
  await saveMail({ ...mailSettings, host: 'other.example.test' }, 400);
  await saveMail({ ...mailSettings, username: 'other-user' }, 400);
  await saveMail({ ...mailSettings, encryption: 'none', username: '' });
  const temp = 'authcheck-' + randomUUID().slice(0, 8);
  const email = temp + '@example.test';
  const password = 'Personal-registered-42!';
  await post(a, user, '/v1/account/register/code', { email }, 202);
  const signupCode = await getCode(email, '注册账号');
  await post(a, user, '/v1/account/register/confirm', { email, username: temp, code: signupCode, password }, 201);
  await post(a, user, '/v1/account/register/confirm', { email, username: temp, code: signupCode, password }, 400);
  await login(await a.newPage(), target, temp, { password });
  await login(await b.newPage(), target, temp, { password });
  const { id } = await (await me(a)).json();
  const record = async () => (await api(owner, admin, '/v1/admin/accounts/' + id)).json();
  const patchStatus = async (status) => {
    await api(owner, admin, '/v1/admin/accounts/' + id, { method: 'PATCH', data: {
      status, revision: (await record()).revision, reason: 'Local session test',
    } });
  };
  await patchStatus('suspended');
  await me(a, 403);
  await me(b, 403);
  await patchStatus('active');
  await me(a, 401);
  await me(b, 401);
  await login(await a.newPage(), target, temp, { password });
  await login(await b.newPage(), target, temp, { password });
  await post(a, user, '/v1/account/change/code', {}, 202);
  const nextPassword = 'Personal-changed-42!';
  await post(a, user, '/v1/account/change/confirm', {
    code: await getCode(email, '修改密码'), password: nextPassword,
  });
  await me(a, 401);
  await me(b, 401);
  await login(await a.newPage(), target, temp, { password: nextPassword });
  await login(await b.newPage(), target, temp, { password: nextPassword });
  await post(control, user, '/v1/account/reset/code', { email }, 202);
  const resetPassword = 'Personal-reset-42!';
  await post(control, user, '/v1/account/reset/confirm', { email, code: await getCode(email, '重置密码'), password: resetPassword });
  await me(a, 401);
  await me(b, 401);
  await login(await a.newPage(), target, temp, { password: resetPassword });
  console.log('Passed SMTP retention, email registration, suspension, password change and password reset');
} finally {
  await browser.close();
}
