import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { localPassword } from './local-config.mjs';

export const fixtureCode = '684251';

function redisKey(scope, value) {
  return 'personal-agent:' + scope + ':' + createHash('sha256').update(value).digest('hex');
}

export function redis(target, ...command) {
  assert.equal(target.profile, 'auth-test');
  return execFileSync('redis-cli', ['-h', '127.0.0.1', '-p', String(target.ports.redis), ...command], { encoding: 'utf8' }).trim();
}

export function setChallengeAnswer(target, id) {
  const key = redisKey('challenge', '127.0.0.1:' + id);
  const ttl = Number(redis(target, 'PTTL', key));
  assert.ok(ttl > 0 && ttl <= 120000, 'challenge has a two-minute lifetime');
  redis(target, 'HSET', key, 'answer', redisKey(id, fixtureCode));
}

export function sessionKey(value) {
  return redisKey('session', value);
}

export function clearLoginLimits(target) {
  redis(target, 'DEL', ...['challenge-ip', 'attempt-ip', 'password-ip'].map((scope) => redisKey(scope, '127.0.0.1')),
    ...['owner', 'operator', 'user'].map((name) => redisKey('password-name', name)));
}

export async function login(page, target, username, { entry = '/', destination = '/', password = localPassword, beforeSubmit } = {}) {
  await page.route('**/v1/session/challenge', async (route) => {
    const response = await route.fetch();
    if (response.ok()) {
      const { id, image } = await response.json();
      assert.match(image, /^data:image\/png;base64,/);
      setChallengeAnswer(target, id);
    }
    await route.fulfill({ response });
  });
  const { origins } = target;
  const admin = destination !== '/';
  await page.goto(new URL(admin && entry !== '/' ? '/admin' + entry : entry, origins.user).href);
  await page.locator('img[src^="data:image/png;base64,"]').waitFor();
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByLabel('数字验证码', { exact: true }).fill(fixtureCode);
  await beforeSubmit?.(page);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL((url) => url.origin === origins.user && url.pathname === (admin ? '/admin' + destination : destination));
  await (admin ? page.getByRole('navigation', { name: '管理后台' }) :
    page.getByRole('button', { name: '会话列表', exact: true })).waitFor();
}

export async function api(context, origin, path, { method = 'GET', data, status = 200, headers = {} } = {}) {
  const response = await context.request.fetch(origin + path, {
    method, data, headers: { Origin: origin, ...headers }, maxRedirects: 0,
  });
  assert.equal(response.status(), status, path + ' ' + (response.status() === status ? '' : await response.text()));
  return response;
}


export const builtinPath = '/v1/admin/builtin-tools';
export const builtinFixtureKey = 'local-mock-key-builtin';
export const setBuiltinFixtureKey = (context, origin, apiKey = builtinFixtureKey) =>
  api(context, origin, builtinPath + '/credential', { method: 'PUT', data: { apiKey } });
