import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, pgBin } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const root = '/v1/conversations';
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
await context.addInitScript(() => {
  const fetchOriginal = window.fetch.bind(window);
  const streams = new Set();
  let paused = false;
  window.setRecommendationEventsPaused = (value) => {
    paused = value;
    if (paused) for (const stream of streams) stream.abort();
  };
  window.fetch = (resource, options) => {
    const url = typeof resource === 'string' ? resource : resource.url ?? resource.href;
    if (new URL(url, location.href).pathname !== '/v1/events') return fetchOriginal(resource, options);
    if (paused) return Promise.reject(new TypeError('SSE connection interrupted for verification'));
    const stream = new AbortController();
    streams.add(stream);
    options?.signal?.addEventListener('abort', () => streams.delete(stream), { once: true });
    const signal = options?.signal ? AbortSignal.any([options.signal, stream.signal]) : stream.signal;
    return fetchOriginal(resource, { ...options, signal });
  };
});
const page = await context.newPage();
const group = page.getByRole('group', { name: '推荐追问' });
const input = page.getByRole('textbox', { name: '消息' });
const button = group.getByRole('button', { name: '华东区哪些品类下滑最多？' });
const modelId = 'mock-a/chat';
const initial = '分析华东区销售降幅 ' + randomUUID().slice(0, 8);
const sql = (statement) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-Atc', statement], { encoding: 'utf8' }).trim();

async function waitForState(turnId, state) {
  assert.match(turnId, /^[0-9a-f-]{36}$/);
  for (let attempt = 0; attempt < 100; attempt++) {
    if (sql(`SELECT follow_up_state FROM conversation_turns WHERE id='${turnId}'`) === state) return;
    await delay(100);
  }
  assert.fail('Follow-up state did not reach ' + state);
}

try {
  clearLoginLimits(target);
  await login(page, target, 'user');
  await page.getByRole('combobox', { name: '模型' }).selectOption(modelId);
  const created = page.waitForResponse((response) => response.url() === user + root && response.request().method() === 'POST');
  await input.fill(initial);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const first = await (await created).json();
  const path = root + '/' + first.id;
  const source = page.locator('#message-' + first.assistantMessageId);
  await source.locator('[data-status="completed"]').first().waitFor();
  assert.equal(await group.count(), 0, 'main answer finishes before the recommendation');
  await button.waitFor();
  assert.equal(await group.getByRole('button').count(), 4);
  assert.equal(await source.getByRole('group', { name: '推荐追问' }).count(), 1);
  assert.ok(await group.getByRole('button').evaluateAll((buttons) => buttons.every((item) => {
    const rect = item.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= window.innerWidth;
  })), 'recommendations fit mobile width');

  await page.reload();
  if (!(await group.isVisible())) {
    await page.getByRole('button', { name: '会话列表', exact: true }).click();
    await page.getByRole('navigation', { name: '云端对话' }).getByRole('button', { name: initial, exact: true }).click();
  }
  await button.waitFor();
  await input.fill('保留这段草稿');
  const requestBody = { modelId, content: await button.textContent(), attachmentIds: [], followUpFromMessageId: first.assistantMessageId };
  const delivered = page.waitForResponse((response) => response.url() === user + path + '/turns' && response.request().method() === 'POST');
  await button.focus();
  await button.press('Enter');
  const response = await delivered;
  assert.equal(response.status(), 202, await response.text());
  const sent = response.request();
  const second = await response.json();
  assert.equal(sent.postDataJSON().content, requestBody.content);
  assert.deepEqual(sent.postDataJSON().attachmentIds, []);
  assert.equal(sent.postDataJSON().followUpFromMessageId, first.assistantMessageId);
  await source.getByRole('group', { name: '推荐追问' }).waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), '保留这段草稿');
  await page.waitForFunction(() => document.activeElement?.id === 'conversation-message');
  const idempotencyKey = sent.headers()['idempotency-key'];
  const repeat = async (key, status, data = sent.postDataJSON()) => (await api(context, user, path + '/turns', {
    method: 'POST', status, data, headers: { 'Idempotency-Key': key },
  })).json();
  assert.deepEqual(await repeat(idempotencyKey, 202), second);
  assert.equal((await repeat(randomUUID(), 409)).error.code, 'FOLLOW_UP_STALE');

  await page.evaluate(() => window.setRecommendationEventsPaused(true));
  await waitForState(second.turnId, 'ready');
  const nextGroup = page.locator('#message-' + second.assistantMessageId).getByRole('group', { name: '推荐追问' });
  assert.equal(await nextGroup.count(), 0);
  await page.evaluate(() => window.setRecommendationEventsPaused(false));
  await nextGroup.getByRole('button').first().waitFor();
  await api(context, user, path, { method: 'PATCH', data: { archived: true } });
  assert.equal((await repeat(randomUUID(), 409, { ...requestBody, followUpFromMessageId: second.assistantMessageId })).error.code, 'FOLLOW_UP_STALE');
  assert.deepEqual(await repeat(idempotencyKey, 202), second);
  const saved = await (await api(context, user, path)).json();
  assert.equal(saved.messages.length, 4);
  assert.equal(saved.messages[1].followUpQuestions.length, 4);
  assert.equal(saved.messages[2].followUpQuestions, undefined);

  for (const content of ['推荐追问输出错误', '推荐追问供应商出错']) {
    const failed = await (await api(context, user, root, { method: 'POST', status: 202, data: { content, modelId },
      headers: { 'Idempotency-Key': randomUUID() } })).json();
    await waitForState(failed.turnId, 'skipped');
    const snapshot = await (await api(context, user, root + '/' + failed.id)).json();
    const answer = snapshot.messages.find(({ id }) => id === failed.assistantMessageId);
    assert.equal(answer.status, 'completed');
    assert.match(answer.content, /complete/);
    assert.equal(answer.followUpQuestions, undefined);
  }
  console.log('PASS Web follow-up ordering, snapshot and SSE recovery, mobile keyboard focus, draft, stale and idempotent sends, archive and auxiliary failure.');
} finally {
  await browser.close();
}
