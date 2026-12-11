import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = () => browser.newContext({ viewport: { width: 1280, height: 820 }, ignoreHTTPSErrors: true });
const root = '/v1/conversations';
const marker = randomUUID().slice(0, 8);
const prompt = '首条对话 ' + marker;
const renamed = '已重命名 ' + marker;
const resumed = '断线期间重命名 ' + marker;
const textbox = (page) => page.getByRole('textbox', { name: '消息' });
const sync = (page) => page.getByText('实时同步', { exact: true });
const nav = (page, name = '云端对话') => page.getByRole('navigation', { name, exact: true });
const row = (page, title, group) => nav(page, group).getByRole('button', { name: title, exact: true });
const snapshot = async (context) => (await api(context, user, root)).json();

async function action(page, title, name) {
  await page.getByRole('button', { name: '对话操作：' + title, exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

async function rename(page, title, next, checkBlank = false) {
  await action(page, title, '重命名');
  const form = page.getByRole('dialog', { name: '重命名对话' });
  if (checkBlank) {
    await form.getByLabel('对话标题').fill('   ');
    await form.getByRole('button', { name: '保存' }).click();
    await form.getByText('请输入对话标题。').waitFor();
  }
  await form.getByLabel('对话标题').fill(next);
  await form.getByRole('button', { name: '保存' }).click();
  await form.waitFor({ state: 'hidden' });
}

try {
  clearLoginLimits(target);
  const a = await device(), b = await device(), outsider = await device();
  await b.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    let paused = false;
    let stream;
    window.replayedCursors = [];
    window.pauseEvents = () => { paused = true; stream?.abort(); };
    window.resumeEvents = () => { paused = false; };
    window.fetch = (input, options) => {
      const url = new URL(input, location.origin);
      if (url.pathname !== '/v1/events') return fetch(input, options);
      if (paused) return Promise.reject(new TypeError('Test SSE disconnected'));
      stream = new AbortController();
      window.replayedCursors.push(url.searchParams.get('after'));
      return fetch(input, { ...options, signal: AbortSignal.any([stream.signal, options.signal]) });
    };
  });
  const first = await a.newPage(), second = await b.newPage();
  await login(first, target, 'user');
  await login(second, target, 'user');
  await login(await outsider.newPage(), target, 'owner', { destination: '/accounts' });
  assert.notEqual((await a.cookies(user))[0].value, (await b.cookies(user))[0].value);
  await sync(second).waitFor();

  const before = await snapshot(a);
  await first.getByRole('button', { name: '新建对话' }).click();
  await textbox(first).fill('只写草稿 ' + marker);
  const model = await first.getByRole('combobox', { name: '模型' }).inputValue();
  const options = await first.getByRole('combobox', { name: '模型' }).locator('option').evaluateAll((items) => items.map((item) => item.value));
  const alternative = options.find((id) => id && id !== model);
  assert.ok(alternative, 'local model fixture offers an alternative');
  await first.getByRole('combobox', { name: '模型' }).selectOption(alternative);
  await first.getByRole('button', { name: '公告' }).click();
  await first.reload();
  await textbox(first).waitFor();
  assert.equal(await textbox(first).inputValue(), '');
  assert.deepEqual(await snapshot(a), before, 'draft did not add a conversation or advance the event cursor');

  let sendCount = 0;
  const keys = [];
  let committed;
  await first.route(user + root, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    sendCount++;
    keys.push(route.request().headers()['idempotency-key']);
    const response = await route.fetch();
    if (sendCount === 1) {
      assert.equal(response.status(), 202);
      committed = await response.json();
      return route.abort('timedout');
    }
    await route.fulfill({ response });
  });
  await textbox(first).fill(prompt);
  // Dispatch twice in the same browser task, before the submission completes.
  await textbox(first).evaluate((element) => { element.form.requestSubmit(); element.form.requestSubmit(); });
  await first.getByText('发送未获确认，请重试。').waitFor();
  assert.equal(sendCount, 1);
  assert.equal(await textbox(first).inputValue(), prompt);
  await row(second, prompt).waitFor();
  const path = root + '/' + committed.id;
  await first.getByRole('button', { name: '发送' }).click();
  await first.getByRole('heading', { name: prompt, exact: true }).waitFor();
  assert.equal(sendCount, 2);
  assert.equal(keys[0], keys[1]);
  const saved = (await snapshot(a)).conversations.filter((item) => item.title === prompt);
  assert.deepEqual(saved.map(({ id }) => id), [committed.id]);
  const detail = async () => (await api(a, user, path)).json();
  assert.deepEqual((await detail()).messages.map(({ id }) => id), [committed.userMessageId, committed.assistantMessageId]);
  await api(a, user, root, { method: 'POST', headers: { 'Idempotency-Key': keys[0] }, status: 409,
    data: { content: 'different', modelId: model } });
  await row(second, prompt).click();
  await second.getByRole('log').getByText(prompt, { exact: true }).waitFor();

  await api(outsider, user, path, { status: 404 });
  await api(outsider, user, path, { method: 'PATCH', data: { title: 'other account', pinned: true, archived: false }, status: 404 });
  assert.ok(!(await snapshot(outsider)).conversations.some(({ id }) => id === committed.id));
  await api(a, user, path, { method: 'PATCH', data: { title: ' \n ' }, status: 400 });
  await rename(first, prompt, renamed, true);
  await second.getByRole('heading', { name: renamed, exact: true }).waitFor();
  await action(first, renamed, '置顶');
  await row(second, renamed, '置顶对话').waitFor();

  const attachment = await a.request.post(user + path + '/files', {
    headers: { Origin: user },
    multipart: { file: { name: 'keep.txt', mimeType: 'text/plain', buffer: Buffer.from(marker) } },
  });
  assert.equal(attachment.status(), 201, await attachment.text());
  const file = path + '/files/' + (await attachment.json()).id;
  await first.reload();
  await row(first, renamed, '置顶对话').click();
  await first.getByRole('heading', { name: renamed, exact: true }).waitFor();
  await action(first, renamed, '取消置顶');
  await row(second, renamed).waitFor();
  await first.locator('.turn-overview[data-status="completed"]').waitFor();

  const running = '归档时继续生成 ' + marker;
  await textbox(first).fill(running);
  await first.getByRole('button', { name: '发送' }).click();
  await second.getByRole('log').getByText(running, { exact: true }).waitFor();
  await second.locator('.message-status[data-status="generating"]').waitFor();
  await action(first, renamed, '归档');
  await second.locator('.archived-status').waitFor();
  await row(second, renamed).waitFor({ state: 'hidden' });
  await second.getByRole('log').getByText(running, { exact: true }).waitFor();
  await second.locator('.message-status[data-status="completed"]').nth(1).waitFor();
  assert.equal(await (await api(b, user, file)).text(), marker);
  await first.reload();
  await first.getByRole('button', { name: '已归档', exact: true }).click();
  await row(first, renamed, '已归档对话').click();
  await first.getByRole('heading', { name: renamed, exact: true }).waitFor();

  await sync(second).waitFor();
  let snapshotRequests = 0;
  second.on('request', (request) => { if (new URL(request.url()).pathname === root) snapshotRequests++; });
  const lastBeforePause = (await snapshot(b)).lastEventId;
  await second.evaluate(() => { window.replayedCursors.length = 0; window.pauseEvents(); });
  await second.getByText('正在重连…', { exact: true }).waitFor();
  await rename(first, renamed, resumed);
  await row(first, resumed, '已归档对话').waitFor();
  await action(first, resumed, '取消归档');
  await row(first, resumed).waitFor();
  assert.equal(await second.getByRole('heading', { name: renamed, exact: true }).count(), 1);
  await second.evaluate(() => window.resumeEvents());
  await second.getByRole('heading', { name: resumed, exact: true }).waitFor();
  await second.locator('.archived-status').waitFor({ state: 'hidden' });
  await row(second, resumed).waitFor();
  assert.equal(snapshotRequests, 0, 'recovery replayed the stream without replacing the snapshot');
  const [replayed] = await second.evaluate(() => window.replayedCursors);
  assert.ok(replayed && BigInt(replayed) <= BigInt(lastBeforePause));
  await first.reload();
  await row(first, resumed).waitFor();
  assert.equal((await detail()).conversation.archived, false);
  assert.equal((await detail()).conversation.pinned, false);

  const background = '后台会话 ' + marker;
  const created = await (await api(a, user, root, { method: 'POST', status: 202,
    headers: { 'Idempotency-Key': randomUUID() }, data: { content: background, modelId: model } })).json();
  const indicator = (page, status) => row(page, background).locator(`.history-activity[data-status="${status}"]`);
  const activityPath = root + '/' + created.id;
  const readPath = activityPath + '/results/' + created.assistantMessageId + '/read';
  await indicator(second, 'generating').waitFor();
  await indicator(second, 'completed').waitFor();
  await first.reload();
  await indicator(first, 'completed').waitFor();
  await api(outsider, user, readPath, { method: 'POST', status: 404 });
  await api(a, user, activityPath + '/results/' + committed.assistantMessageId + '/read', { method: 'POST', status: 204 });
  const unread = (await snapshot(a)).conversations.find(({ id }) => id === created.id)?.unreadResult;
  assert.deepEqual(unread, { messageId: created.assistantMessageId, status: 'completed' });

  await first.bringToFront();
  await row(first, background).click();
  await first.getByRole('log').getByText(background, { exact: true }).waitFor();
  await indicator(first, 'completed').waitFor({ state: 'hidden' });
  await indicator(second, 'completed').waitFor({ state: 'hidden' });
  assert.equal((await snapshot(b)).conversations.find(({ id }) => id === created.id)?.unreadResult, undefined);
  console.log('Passed conversation history, reconnect replay, background progress, persistent unread results and cross-device read sync.');
} finally {
  await browser.close();
}
