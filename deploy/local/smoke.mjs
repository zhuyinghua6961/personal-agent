import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { readEvents } from '../../frontend/user/src/sse.mjs';
import { localAccessToken } from './oidc-client.mjs';
import { submitLogin } from './login-form.mjs';
import { oidc, origins, state } from './settings.mjs';
import { until } from './support.mjs';

const run = randomUUID().slice(0, 8);
const modelConfig = '/v1/admin/model-config';
const baselineModel = 'mock-a/chat';
const extraModel = `mock-a/smoke-${run}`;
const v1Reply = 'Mock A / mock-chat-v1 | first | second | third | complete';
const v2Upstream = `mock-chat-${run}`;
const v2Reply = `Mock A / ${v2Upstream} | first | second | third | complete`;
const announcements = '/v1/admin/announcements';
const title = `Smoke ${run}`;
const conversationPath = (id) => `/v1/conversations/${id}`;
const bridgeToken = (await readFile(join(state, 'bridge-token'), 'utf8')).trim();

function request(token, path, { method = 'GET', body, headers, expected = 200, origin = origins.backend } = {}) {
  return fetch(origin + path, {
    method, signal: AbortSignal.timeout(25_000), headers: { ...headers, Authorization: 'Bearer ' + token,
      ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (response) => {
    if (response.status !== expected) {
      assert.fail(`${method} ${path}: expected ${expected}, got ${response.status} ${(await response.text()).slice(0, 600)}`);
    }
    return response;
  });
}

const json = async (...args) => (await request(...args)).json();
const getModels = (token) => json(token, '/v1/models').then(({ models }) => models.map(({ id }) => id).sort());
const waitText = (page, text) => page.getByText(text, { exact: true }).waitFor();

async function login(context, client, account, intercept = false) {
  const page = await context.newPage();
  if (intercept) {
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      let active;
      let paused = false;
      const attempts = [];
      window.smokeSse = {
        pause() { paused = true; active?.abort(); },
        resume() { paused = false; },
        attempts,
      };
      window.fetch = (input, options) => {
        const url = new URL(input, location.origin);
        if (url.pathname !== '/v1/events') return original(input, options);
        if (paused) return Promise.reject(new TypeError('Smoke test temporarily disconnected SSE'));
        active = new AbortController();
        attempts.push(url.searchParams.get('after'));
        return original(input, { ...options, signal: AbortSignal.any([active.signal, options.signal]) });
      };
    });
  }
  await page.goto(client.origin);
  await page.getByRole('button', { name: '通过身份服务登录' }).click();
  await submitLogin(page, account === '所有者' ? 'owner' : 'user');
  await page.waitForURL((url) => url.origin === client.origin && url.pathname !== '/auth/callback');
  const token = await page.evaluate(({ issuer, clientId }) => {
    return JSON.parse(sessionStorage.getItem(`oidc.user:${issuer}:${clientId}`))?.access_token;
  }, { issuer: oidc.issuer, clientId: client.clientId });
  assert(token, 'Browser OIDC callback did not store an access token');
  return { page, token };
}

async function jsonAfter(page, path, method, action, status) {
  const responsePromise = page.waitForResponse((response) =>
    new URL(response.url()).pathname === path && response.request().method() === method);
  await action();
  const response = await responsePromise;
  assert.equal(response.status(), status, `${method} ${path}`);
  return response.json();
}

async function instantReply(token, modelId) {
  const response = await request(token, '/v1/chat/stream', {
    method: 'POST', body: { modelId, messages: [{ role: 'user', content: title }] },
  });
  let text = '';
  let done = false;
  for await (const frame of readEvents(response.body)) {
    if (frame.event === 'delta') text += JSON.parse(frame.data).text;
    if (frame.event === 'done') done = true;
    assert.notEqual(frame.event, 'error', frame.data);
  }
  assert(done, 'Instant stream did not terminate with done');
  return text;
}

const browser = await chromium.launch({
  executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined,
});
const cleanup = [];
try {
  const [adminContext, contextA, contextB] = await Promise.all([
    browser.newContext(), browser.newContext(), browser.newContext({ viewport: { width: 390, height: 844 } }),
  ]);
  for (const context of [adminContext, contextA, contextB]) context.setDefaultTimeout(12_000);
  const [owner, a, b] = await Promise.all([
    login(adminContext, oidc.admin, '所有者'),
    login(contextA, oidc.user, '普通账号'),
    login(contextB, oidc.user, '普通账号', true),
  ]);
  const admin = owner.page;
  assert(a.token !== b.token, 'Device sessions must have independent access tokens');
  for (const device of [a, b]) assert.equal((await json(device.token, '/v1/me')).id, 'local-user');
  assert.equal((await json(owner.token, '/v1/admin/me')).role, 'owner');
  assert.equal((await json(a.token, '/v1/admin/me', { expected: 401 })).error.code, 'UNAUTHENTICATED');
  assert.equal((await json(owner.token, '/v1/me', { expected: 401 })).error.code, 'UNAUTHENTICATED');
  const wrongRole = await localAccessToken(oidc.admin, 'user');
  assert.equal((await json(wrongRole, '/v1/admin/me', { expected: 403 })).error.code, 'FORBIDDEN');
  await admin.getByRole('heading', { name: '账号', exact: true }).waitFor();
  console.log('OIDC browser login, separate audiences, database roles and accounts page passed');

  const invitationPath = '/v1/admin/account-invitations';
  await admin.getByRole('button', { name: '邀请账号' }).click();
  const dialog = admin.getByRole('dialog');
  await dialog.getByLabel('邮箱', { exact: true }).fill(`smoke-${run}@example.test`);
  const invite = await jsonAfter(admin, invitationPath, 'POST', () => dialog.getByRole('button', { name: '发送邀请' }).click(), 202);
  assert.equal(invite.status, 'pending');
  await waitText(dialog, '已发送');
  await json(bridgeToken, `/bridge/invitations/${invite.id}/accept`, { method: 'POST', origin: origins.identity });
  await waitText(dialog, '已接受');
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  console.log('Invitation worker moved pending → sent → accepted');

  const { id: suspendedConversation } = await json(a.token, '/v1/conversations', { method: 'POST', body: { title }, expected: 201 });
  const accountPath = '/v1/admin/accounts/local-user';
  await admin.getByRole('button', { name: 'user@example.test', exact: true }).click();
  async function setStatus(status) {
    await dialog.getByLabel('调整状态').selectOption(status);
    await dialog.getByLabel('操作原因').fill(`${title} ${status}`);
    return jsonAfter(admin, accountPath, 'PATCH', () => dialog.getByRole('button', { name: '保存变更' }).click(), 200);
  }
  const accountBefore = await json(owner.token, accountPath);
  assert.equal(accountBefore.status, 'active');
  const suspended = await setStatus('suspended');
  assert.equal(suspended.status, 'suspended');
  cleanup.push(async () => {
    const current = await json(owner.token, accountPath);
    if (current.status === 'suspended' && current.revision === suspended.revision) {
      await json(owner.token, accountPath, { method: 'PATCH',
        body: { revision: current.revision, status: 'active', reason: title + ' cleanup' } });
    }
  });
  assert.equal((await json(a.token, conversationPath(suspendedConversation) + '/turns', {
    method: 'POST', expected: 403, headers: { 'Idempotency-Key': randomUUID() },
    body: { content: title, modelId: baselineModel },
  })).error.code, 'ACCOUNT_SUSPENDED');
  assert.equal((await json(a.token, '/v1/events', { expected: 403 })).error.code, 'ACCOUNT_SUSPENDED');
  assert.equal((await setStatus('active')).status, 'active');
  assert.equal((await json(a.token, '/v1/me')).id, 'local-user');
  await dialog.getByRole('button', { name: '关闭', exact: true }).first().click();
  console.log('Suspended account could not submit a turn or reconnect with its original token');

  await admin.getByRole('link', { name: '模型配置' }).click();
  await admin.getByRole('heading', { name: '模型配置', exact: true }).waitFor();
  const initial = await json(owner.token, modelConfig);
  const baselineCatalog = await getModels(a.token);
  assert(baselineCatalog.includes(baselineModel) && baselineCatalog.includes('mock-b/chat'), 'Expected both YAML mock models');
  assert(initial.activeConfig.providers.every(({ hasApiKey }) => hasApiKey), 'YAML credentials were not imported');
  assert.doesNotMatch(JSON.stringify(initial), /credentialRef|local-mock-key/);
  assert.equal((await json(owner.token, `/internal/v1/model-config/versions/${initial.activeVersionId}`, { expected: 401 })).error.code,
    'UNAUTHENTICATED');
  await waitText(admin, initial.activeVersionId);
  await admin.getByRole('button', { name: '草稿', exact: true }).click();
  const provider = admin.locator('.model-provider-edit').filter({ has: admin.getByRole('heading', { name: 'Mock A', exact: true }) });
  const originalChat = provider.locator('.model-model-fields').filter({ has: admin.getByRole('button', { name: '移除模型 Mock A Chat', exact: true }) });
  await originalChat.getByLabel('上游模型').fill(v2Upstream);
  await provider.getByRole('button', { name: '添加模型' }).click();
  const extra = provider.locator('.model-model-fields').last();
  await extra.getByLabel('模型名称').fill(title);
  await extra.getByLabel('模型 ID').fill('smoke-' + run);
  await extra.getByLabel('上游模型').fill(v2Upstream);
  const draft = await jsonAfter(admin, modelConfig + '/draft', 'PUT', () => admin.getByRole('button', { name: '保存草稿' }).click(), 200);
  cleanup.push(async () => {
    const current = await json(owner.token, modelConfig);
    if (current.draft.revision !== draft.revision) return;
    const providers = initial.draft.providers.map(({ hasApiKey, ...provider }) => provider);
    await json(owner.token, modelConfig + '/draft', { method: 'PUT', body: { revision: draft.revision, providers } });
  });
  await admin.getByLabel('启用的模型').selectOption(extraModel);
  await admin.getByRole('button', { name: '测试连接' }).click();
  await admin.getByRole('status').filter({ hasText: '连接成功' }).waitFor();
  await admin.getByLabel('发布原因').fill(title);

  // Both browser contexts open the same saved conversation before A submits the turn.
  const { id: conversation } = await json(a.token, '/v1/conversations', {
    method: 'POST', body: { title: title + ' 对话' }, expected: 201,
  });
  const { id: queued } = await json(a.token, '/v1/conversations', {
    method: 'POST', body: { title: title + ' 排队' }, expected: 201,
  });
  for (const { page } of [a, b]) {
    await page.getByRole('button', { name: title + ' 对话' }).click();
    await page.getByLabel('模型', { exact: true }).selectOption(baselineModel);
    await waitText(page, '实时同步');
  }
  const initialCursor = await b.page.evaluate(() => window.smokeSse.attempts.at(-1));
  await a.page.getByRole('textbox', { name: '消息', exact: true }).fill(title);
  const turn = await jsonAfter(a.page, conversationPath(conversation) + '/turns', 'POST',
    () => a.page.getByRole('button', { name: '发送', exact: true }).click(), 202);
  await Promise.all([a, b].map(({ page }) => waitText(page, 'Mock A / mock-chat-v1')));
  const middle = await json(b.token, conversationPath(conversation));
  assert.equal(middle.messages.at(-1).id, turn.assistantMessageId);
  assert.equal(middle.messages.at(-1).status, 'generating');

  const pending = await json(a.token, conversationPath(queued) + '/turns', { method: 'POST', expected: 202,
    headers: { 'Idempotency-Key': randomUUID() }, body: { modelId: baselineModel, content: title } });
  assert.equal((await json(b.token, conversationPath(queued))).messages.at(-1).status, 'queued');
  await b.page.evaluate(() => window.smokeSse.pause());
  await a.page.close();
  const published = await jsonAfter(admin, modelConfig + '/publish', 'POST',
    () => admin.getByRole('button', { name: '发布版本' }).click(), 201);
  cleanup.push(async () => {
    const current = await json(owner.token, modelConfig);
    if (current.activeVersionId === published.versionId) {
      await json(owner.token, modelConfig + '/rollback', { method: 'POST', expected: 201,
        body: { targetVersionId: initial.activeVersionId, expectedActiveVersionId: current.activeVersionId, reason: title + ' cleanup' } });
    }
  });
  assert.equal((await json(b.token, conversationPath(conversation))).messages.at(-1).status, 'generating');
  assert.equal((await json(b.token, conversationPath(queued))).messages.at(-1).status, 'queued');
  assert.deepEqual(await getModels(b.token), [...baselineCatalog, extraModel].sort());
  await b.page.getByRole('button', { name: '刷新模型目录' }).click();
  await b.page.locator(`select option[value="${extraModel}"]`).waitFor({ state: 'attached' });

  const [newReply, finished] = await Promise.all([
    instantReply(b.token, baselineModel),
    until('first turn after A disconnected', async () => {
      const { messages } = await json(b.token, conversationPath(conversation));
      return messages.find(({ id, status }) => id === turn.assistantMessageId && status === 'completed');
    }),
  ]);
  assert.equal(newReply, v2Reply);
  assert.equal(finished.content, v1Reply);
  assert.equal(await b.page.getByText(v1Reply, { exact: true }).count(), 0, 'B received completion while its stream was paused');
  await b.page.evaluate(() => window.smokeSse.resume());
  await waitText(b.page, v1Reply);
  await waitText(b.page, '已完成');
  const replayCursor = await b.page.evaluate(() => window.smokeSse.attempts.at(-1));
  assert(BigInt(replayCursor) > BigInt(initialCursor), 'Device B did not resume from its applied event cursor');
  const queuedReply = await until('old queued version', async () => {
    const { messages } = await json(b.token, conversationPath(queued));
    return messages.find(({ id, status }) => id === pending.assistantMessageId && status === 'completed');
  });
  assert.equal(queuedReply.content, v1Reply);
  assert.equal(await b.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  console.log('Same reply on A/B, generation after disconnect, B cursor replay, old queued/running versions and new requests passed');

  await waitText(admin, published.versionId);
  await admin.getByRole('button', { name: '发布历史' }).click();
  await admin.getByRole('row').filter({ hasText: initial.activeVersionId }).getByRole('button', { name: '回滚', exact: true }).click();
  await admin.getByLabel('回滚原因').fill(title);
  const rolledBack = await jsonAfter(admin, modelConfig + '/rollback', 'POST',
    () => admin.getByRole('button', { name: '确认回滚' }).click(), 201);
  assert.notEqual(rolledBack.versionId, initial.activeVersionId);
  assert.deepEqual(await getModels(b.token), baselineCatalog);
  await b.page.getByRole('button', { name: '刷新模型目录' }).click();
  await b.page.locator(`select option[value="${extraModel}"]`).waitFor({ state: 'detached' });
  assert.equal(await instantReply(b.token, baselineModel), v1Reply);
  console.log('Admin rollback restored the user catalog and Runtime response');

  // Device A signs back in using its original browser context and a fresh user authorization.
  const newA = await login(contextA, oidc.user, '普通账号');
  await admin.getByRole('link', { name: '站内公告' }).click();
  await admin.getByRole('heading', { name: '站内公告', exact: true }).waitFor();
  await admin.getByRole('button', { name: '新建草稿' }).click();
  await admin.getByLabel('标题').fill(title);
  await admin.getByLabel('正文').fill('双设备已读验证');
  const announcement = await jsonAfter(admin, announcements, 'POST',
    () => admin.getByRole('button', { name: '保存草稿' }).click(), 201);
  await admin.getByRole('button', { name: '预览' }).click();
  await waitText(admin, '双设备已读验证');
  const live = await jsonAfter(admin, `${announcements}/${announcement.id}/publish`, 'POST',
    () => admin.getByRole('button', { name: '立即发布' }).click(), 200);
  cleanup.push(async () => {
    const result = await json(b.token, '/v1/announcements');
    if (result.items.some(({ id }) => id === announcement.id)) {
      await json(owner.token, `${announcements}/${announcement.id}/withdraw`, { method: 'POST',
        body: { revision: live.revision, reason: title + ' cleanup' } });
    }
  });
  for (const { page } of [newA, b]) await page.getByRole('button', { name: '公告', exact: true }).click();
  const aNotice = newA.page.getByRole('article').filter({ hasText: title });
  const bNotice = b.page.getByRole('article').filter({ hasText: title });
  await bNotice.getByRole('button', { name: '确认已读' }).waitFor();
  await aNotice.getByRole('button', { name: '确认已读' }).click();
  await waitText(aNotice, '已读');
  await b.page.getByRole('button', { name: '刷新公告' }).click();
  await waitText(bNotice, '已读');
  await admin.getByLabel('撤回原因').fill(title);
  await admin.getByRole('button', { name: '撤回公告' }).click();
  await waitText(admin, '公告已撤回');
  for (const { page } of [newA, b]) {
    await page.getByRole('button', { name: '刷新公告' }).click();
    await page.getByRole('article').filter({ hasText: title }).waitFor({ state: 'detached' });
  }
  await admin.getByRole('link', { name: '操作日志' }).click();
  await admin.getByRole('heading', { name: '操作日志', exact: true }).waitFor();
  for (const action of ['创建邀请', '账号变更', '发布模型配置', '回滚模型配置', '测试模型', '发布公告', '撤回公告']) {
    await admin.getByRole('cell', { name: action, exact: true }).first().waitFor();
  }
  console.log('Announcement preview, publish, read state across devices, withdrawal and audit page passed');
} finally {
  try {
    const errors = [];
    for (const restore of cleanup.reverse()) {
      try { await restore(); } catch (error) { errors.push(error); }
    }
    if (errors.length) {
      process.exitCode = 1;
      for (const error of errors) console.error('Smoke cleanup failed:', error.message);
    }
  } finally {
    await browser.close();
  }
}
