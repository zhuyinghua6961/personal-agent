import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { until } from '../../deploy/local/support.mjs';
import { localConfig, pgBin } from './local-config.mjs';
import { issuerFor, localKeycloakCredentials, localKeycloakLogin, localKeycloakPassword } from './local-keycloak.mjs';

const target = localConfig('keycloak');
const { clients, origins, ports } = target;
const issuer = issuerFor(target);
const username = 'account-' + randomUUID().slice(0, 12);
const email = username + '@example.test';
const passwords = ['Account-verify-110!', 'Account-verify-220!', 'Account-verify-330!'];
const keys = await localKeycloakCredentials(target.state);
const digest = (...fields) => createHmac('sha256', Buffer.from(keys.hmac, 'base64'))
  .update(fields.join('\0') + '\0').digest('hex');
const emailDigest = (value) => digest('email', value);
const sql = (text) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-c', text]);
// All fixture browsers and requests share the same loopback address.
sql(`DELETE FROM account_email_limits WHERE scope IN ('send-ip','verify-ip')
  AND identifier=decode('${digest('127.0.0.1')}','hex')`);
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });

async function page() {
  const tab = await browser.newPage();
  tab.setDefaultTimeout(12_000);
  return tab;
}

async function loginForm(tab) {
  await tab.goto(origins.user);
  await tab.getByLabel('用户名或邮箱').waitFor();
}

async function passwordLogin(tab, identifier, password) {
  await tab.getByLabel('用户名或邮箱').fill(identifier);
  await tab.getByLabel('密码', { exact: true }).fill(password);
  await tab.getByRole('button', { name: '登录', exact: true }).click();
}

const workspace = (tab) => tab.getByRole('button', { name: '新建对话' }).waitFor();
const session = (tab) => tab.evaluate(() => JSON.parse(sessionStorage.getItem(Object.keys(sessionStorage)
  .find(key => key.startsWith('oidc.user:')))));
async function api(path, status, body, token, method = body ? 'POST' : 'GET', origin = origins.backend) {
  const res = await fetch(origin + path, { method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: body && JSON.stringify(body),
  });
  const result = await res.json();
  assert.equal(res.status, status, path + ' returned ' + (result.error?.code || res.status));
  return result;
}

async function captured(to, subject) {
  return until('Mailpit message', async () => {
    const search = await fetch(origins.mail + '/api/v1/search?query=' + encodeURIComponent('to:' + to));
    const { messages } = await search.json();
    const item = messages?.find(message => message.Subject.includes(subject));
    if (!item) return false;
    const response = await fetch(origins.mail + '/api/v1/message/' + item.ID);
    return response.json();
  }, { timeout: 12000 });
}

async function code(to, subject) {
  const match = (await captured(to, subject)).Text.match(/验证码：[0-9]{6}/);
  assert.ok(match, 'Expected a six-digit email code');
  return match[0].slice(-6);
}

async function expiredSession(stored) {
  await api('/v1/me', 401, undefined, stored.access_token);
  const refreshed = await fetch(issuer + '/protocol/openid-connect/token', { method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clients.user.id, refresh_token: stored.refresh_token }) });
  assert.equal(refreshed.status, 400);
}

async function completeForm(tab, password, pin) {
  await tab.getByLabel('邮箱验证码').fill(pin);
  await tab.getByLabel('新密码').fill(password);
  await tab.getByRole('button', { name: '更新密码' }).click();
  await tab.getByText('密码已更新，请重新登录').waitFor();
}

try {
  const owner = await page();
  await owner.goto(origins.admin + '/mail');
  await passwordLogin(owner, localKeycloakLogin, localKeycloakPassword);
  await owner.getByRole('heading', { name: '发件邮箱' }).waitFor();
  const ownerToken = (await session(owner)).access_token;
  const smtp = { host: '127.0.0.1', port: ports.smtp, encryption: 'starttls',
    username: 'fixture', from: 'agent@example.test' };
  const mailPassword = randomUUID();
  assert.deepEqual(await api('/v1/admin/mail-settings', 200,
    { ...smtp, password: mailPassword }, ownerToken, 'PUT'), { settings: smtp, hasPassword: true });
  await owner.reload();
  await owner.getByPlaceholder('已配置，输入新密码以更新').waitFor();
  assert.equal(await owner.getByLabel('SMTP 密码').inputValue(), '');
  const updatedSMTP = { ...smtp, port: ports.smtp + 1, encryption: 'tls' };
  await owner.getByLabel('端口').fill(String(updatedSMTP.port));
  await owner.getByLabel('加密方式').selectOption(updatedSMTP.encryption);
  const saving = owner.waitForResponse(response => new URL(response.url()).pathname === '/v1/admin/mail-settings'
    && response.request().method() === 'PUT');
  await owner.getByRole('button', { name: '保存设置' }).click();
  const saved = await saving;
  assert.equal(saved.status(), 200, 'SMTP transport update ' + await saved.text());
  await owner.getByText('发件邮箱已保存。').waitFor();
  assert.deepEqual(await api('/v1/admin/mail-settings', 200, undefined, ownerToken),
    { settings: updatedSMTP, hasPassword: true });
  assert.equal(await owner.getByLabel('SMTP 密码').inputValue(), '');
  for (const change of [{ host: 'smtp.example.test' }, { username: 'another-user' }]) {
    const rejected = await api('/v1/admin/mail-settings', 400, { ...updatedSMTP, ...change }, ownerToken, 'PUT');
    assert.equal(rejected.error.message, '请提供 SMTP 密码');
  }
  assert.deepEqual(await api('/v1/admin/mail-settings', 200, { ...smtp, from: 'updated@example.test' }, ownerToken, 'PUT'),
    { settings: { ...smtp, from: 'updated@example.test' }, hasPassword: true });
  await owner.getByLabel('SMTP 主机').fill('127.0.0.1');
  await owner.getByLabel('端口').fill(String(ports.smtp));
  await owner.getByLabel('加密方式').selectOption('none');
  await owner.getByLabel('SMTP 用户名').fill('');
  await owner.getByLabel('发件地址').fill('agent@example.test');
  await owner.getByRole('button', { name: '保存设置' }).click();
  await owner.getByText('发件邮箱已保存。').waitFor();
  await owner.getByLabel('测试收件邮箱').fill(email);
  await owner.getByRole('button', { name: '发送测试邮件' }).click();
  await owner.getByText('测试邮件已发送。').waitFor();
  await captured(email, '测试邮件');
  const operator = await page();
  await operator.goto(origins.admin + '/accounts');
  await passwordLogin(operator, 'local-operator', localKeycloakPassword);
  await operator.getByRole('heading', { name: '账号管理' }).waitFor();
  assert.equal(await operator.getByRole('link', { name: '发件邮箱' }).count(), 0);
  await api('/v1/admin/mail-settings', 403, undefined, (await session(operator)).access_token);
  await api('/v1/admin/account-invitations', 410, {}, (await session(owner)).access_token);
  console.log('Owner-only SMTP, test mail, admin routing and invitation retirement passed.');

  const first = await page();
  await loginForm(first);
  await first.getByRole('link', { name: '注册账号' }).click();
  await first.getByLabel('用户名').fill(username);
  await first.getByLabel('邮箱', { exact: true }).fill(email);
  await first.getByLabel('密码', { exact: true }).fill(passwords[0]);
  await first.getByRole('button', { name: '发送验证码' }).click();
  await first.getByRole('button', { name: /重新发送/ }).waitFor();
  const registration = await code(email, '注册账号验证码');
  assert.equal((await api('/v1/account/register/confirm', 400, { email, username, password: 'short', code: registration }))
    .error.code, 'PASSWORD_POLICY');
  assert.equal((await api('/v1/account/reset/confirm', 400, { email, code: registration, password: passwords[1] }))
    .error.code, 'INVALID_CODE');
  await first.getByLabel('邮箱验证码').fill(registration);
  await first.getByRole('button', { name: '注册账号', exact: true }).click();
  await first.getByText('注册成功，请登录。').waitFor();
  assert.equal((await api('/v1/account/register/confirm', 400, { email, username, password: passwords[0], code: registration }))
    .error.code, 'INVALID_CODE');
  await first.getByRole('button', { name: '通过身份服务登录' }).click();
  await passwordLogin(first, username, passwords[0]);
  await workspace(first);
  const old = await session(first);
  const { id } = await api('/v1/me', 200, undefined, old.access_token);
  assert.equal((await api('/v1/admin/accounts/' + id, 200, undefined, (await session(owner)).access_token)).role, 'user');

  const second = await page();
  await loginForm(second);
  await passwordLogin(second, email, passwords[0]);
  await workspace(second);
  const third = await page();
  await loginForm(third);
  await third.getByRole('button', { name: '使用邮箱验证码登录' }).click();
  await third.getByLabel('邮箱', { exact: true }).fill(email);
  await third.getByRole('button', { name: '发送验证码' }).click();
  const loginCode = await code(email, '登录验证码');
  await third.getByRole('button', { name: /重新发送/ }).waitFor();
  await third.getByLabel('邮箱验证码').fill(loginCode);
  await third.getByRole('button', { name: '登录', exact: true }).click();
  await workspace(third);
  const thirdSession = await session(third);
  const reused = await page();
  await loginForm(reused);
  await reused.getByRole('button', { name: '使用邮箱验证码登录' }).click();
  await reused.getByLabel('邮箱', { exact: true }).fill(email);
  await reused.getByLabel('邮箱验证码').fill(loginCode);
  await reused.getByRole('button', { name: '登录', exact: true }).click();
  await reused.getByText('验证码错误或已过期').waitFor();
  console.log('Verified-email registration, all three Keycloak login methods and code replay checks passed.');

  await first.getByRole('button', { name: '修改密码' }).click();
  await first.getByRole('button', { name: '发送验证码' }).click();
  const changeCode = await code(email, '修改密码验证码');
  await completeForm(first, passwords[1], changeCode);
  for (const stored of [old, await session(second), thirdSession]) await expiredSession(stored);
  const fourth = await page();
  await loginForm(fourth);
  await passwordLogin(fourth, username, passwords[0]);
  await fourth.getByText('用户名、邮箱或密码有误，请重试。').waitFor();
  await delay(1050);
  await passwordLogin(fourth, username, passwords[1]);
  await workspace(fourth);
  const afterChange = await session(fourth);

  const fifth = await page();
  await loginForm(fifth);
  await fifth.getByRole('link', { name: '忘记密码' }).click();
  await fifth.getByLabel('邮箱', { exact: true }).fill(email);
  await fifth.getByRole('button', { name: '发送验证码' }).click();
  const resetCode = await code(email, '重置密码验证码');
  await completeForm(fifth, passwords[2], resetCode);
  await expiredSession(afterChange);
  await fifth.getByRole('button', { name: '通过身份服务登录' }).click();
  await passwordLogin(fifth, email, passwords[1]);
  await fifth.getByText('用户名、邮箱或密码有误，请重试。').waitFor();
  await delay(1050);
  await passwordLogin(fifth, email, passwords[2]);
  await workspace(fifth);
  console.log('Password change and reset passed. Keycloak rejected both old passwords and revoked prior refresh tokens.');

  const duplicateName = username + '-duplicate@example.test';
  await api('/v1/account/register/code', 202, { email: duplicateName });
  assert.equal((await api('/v1/account/register/confirm', 409, { email: duplicateName, username,
    password: passwords[0], code: await code(duplicateName, '注册账号验证码') })).error.code, 'ACCOUNT_DUPLICATE');
  sql(`DELETE FROM account_email_limits WHERE scope='cooldown:register' AND identifier=decode('${emailDigest(email)}','hex')`);
  await api('/v1/account/register/code', 202, { email });
  assert.equal((await api('/v1/account/register/confirm', 409, { email, username: username + '-duplicate',
    password: passwords[0], code: await code(email, '注册账号验证码') })).error.code, 'ACCOUNT_DUPLICATE');

  const expiring = username + '-expired@example.test';
  await api('/v1/account/register/code', 202, { email: expiring });
  const expiringCode = await code(expiring, '注册账号验证码');
  assert.equal((await api('/v1/account/register/code', 429, { email: expiring })).error.code, 'CODE_RATE_LIMITED');
  sql(`UPDATE account_email_codes SET expires_at=now()-interval '1 second'
      WHERE purpose='register' AND recipient=decode('${emailDigest(expiring)}','hex')`);
  assert.equal((await api('/v1/account/register/confirm', 400, { email: expiring, code: expiringCode,
    username: username + '-expired', password: passwords[0] })).error.code, 'INVALID_CODE');
  const locked = username + '-locked@example.test';
  await api('/v1/account/register/code', 202, { email: locked });
  const correct = await code(locked, '注册账号验证码');
  const wrong = correct === '000000' ? '000001' : '000000';
  for (let i = 0; i < 6; i++) {
    assert.equal((await api('/v1/account/register/confirm', 400,
      { email: locked, code: i === 5 ? correct : wrong, username: username + '-locked', password: passwords[0] })).error.code, 'INVALID_CODE');
  }
  const missing = await api('/v1/account/reset/code', 202, { email: username + '-missing@example.test' });
  assert.deepEqual(missing, { retryAfter: 60 });
  console.log('Duplicates, password policy, expiry, rate limit, purpose mismatch, five wrong attempts and generic reset response passed.');
} finally {
  await browser.close();
}
