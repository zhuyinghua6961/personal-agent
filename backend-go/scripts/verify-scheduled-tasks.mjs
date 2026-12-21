import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const origin = target.origins.user;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const prefix = '/v1/scheduled-tasks';

async function waitFor(check) {
  const deadline = Date.now() + 45_000;
  do {
    const result = await check();
    if (result) return result;
    await delay(300);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for scheduled work');
}

try {
  clearLoginLimits(target);
  const context = await browser.newContext({ viewport: { width: 375, height: 720 }, ignoreHTTPSErrors: true, timezoneId: 'Asia/Shanghai' });
  const page = await context.newPage();
  await login(page, target, 'user');
  const json = async (path, options) => (await api(context, origin, path, options)).json();
  const key = () => ({ 'Idempotency-Key': randomUUID() });
  const draft = await json(prefix + '/draft', { method: 'POST', data: {
    description: '定时草稿验收：每天北京时间 09:00 检查订单。', timeZone: 'Asia/Shanghai',
  } });
  assert.equal(draft.instruction, '检查订单');
  assert.deepEqual(draft.schedule, { type: 'calendar', timeZone: 'Asia/Shanghai', frequency: 'daily', times: [{ time: '09:00' }] });
  const { times: draftTimes } = await json(prefix + '/preview', { method: 'POST', data: draft.schedule });
  assert.equal(draftTimes.length, 3);
  for (const timestamp of draftTimes) assert.equal(new Date(timestamp).toISOString().slice(11, 16), '01:00');

  const sidebar = page.getByRole('dialog', { name: '对话列表' });
  const showSidebar = () => page.getByRole('button', { name: '会话列表', exact: true }).click();
  const showTasks = async () => {
    await showSidebar();
    await sidebar.getByRole('button', { name: '定时任务', exact: true }).click();
  };
  const tasks = async () => (await json(prefix)).tasks;
  const listTask = async (name) => (await tasks()).find((task) => task.name === name);
  const row = (name) => page.getByRole('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
  const runsPath = (task) => prefix + '/' + task.id + '/runs';
  const waitForRun = (task, id) => waitFor(async () => {
    const { runs } = await json(runsPath(task));
    const run = runs.find((item) => item.id === id);
    if (['failed', 'skipped', 'cancelled'].includes(run?.status)) assert.fail(JSON.stringify(run));
    return run?.status === 'succeeded' ? run : null;
  });
  const runTask = async (task) => {
    const { runId } = await json(runsPath(task), { method: 'POST', status: 202, headers: key() });
    return waitForRun(task, runId);
  };
  const conversationPath = (id) => '/v1/conversations/' + id;
  const archive = (id) => json(conversationPath(id), { method: 'PATCH', data: { archived: true } });
  const fillTask = async (name) => {
    await page.getByLabel('任务名称').fill(name);
    await page.getByLabel('任务说明').fill('Explain why the sky is blue.');
  };
  const nameTag = randomUUID().slice(0, 8);
  const manualName = '手动定时验收 ' + nameTag;
  const chatName = '对话定时验收 ' + nameTag;

  await showSidebar();
  const taskLink = sidebar.getByRole('button', { name: '定时任务', exact: true });
  const newChatLink = sidebar.getByRole('button', { name: '新建对话', exact: true });
  assert.ok((await newChatLink.boundingBox()).y < (await taskLink.boundingBox()).y);
  await taskLink.click();
  await page.getByRole('button', { name: '新建任务' }).click();
  await fillTask(manualName);
  await page.getByLabel('重复周期').selectOption('weekly');
  await page.getByRole('button', { name: '添加时间点' }).click();
  await page.getByLabel('星期', { exact: true }).last().selectOption('5');
  await page.getByLabel('时间', { exact: true }).last().fill('17:00');
  await page.getByRole('button', { name: '预览执行时间' }).click();
  const preview = page.getByRole('list', { name: '未来执行时间' });
  await preview.waitFor();
  assert.equal(await preview.getByRole('listitem').count(), 3);
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth), 'mobile schedule editor overflows');
  await page.getByRole('button', { name: '保存任务' }).click();
  await row(manualName).waitFor();
  const manual = await listTask(manualName);
  assert.equal(manual.conversationId, null);
  assert.deepEqual(manual.schedule.times, [{ day: 1, time: '08:00' }, { day: 5, time: '17:00' }]);
  await row(manualName).getByRole('button', { name: '暂停' }).click();
  await row(manualName).getByRole('button', { name: '恢复' }).waitFor();
  const accepted = page.waitForResponse((response) => response.url().endsWith(runsPath(manual)) && response.status() === 202);
  await row(manualName).getByRole('button', { name: '立即运行' }).click();
  const { runId } = await (await accepted).json();
  const first = await waitForRun(manual, runId);
  const next = await runTask(manual);
  assert.equal(next.executionConversationId, first.executionConversationId);
  await row(manualName).getByRole('button', { name: '打开对话' }).click();
  await page.getByText('定时任务报告', { exact: true }).first().waitFor();
  assert.equal((await json(conversationPath(first.executionConversationId))).messages.filter(({ scheduledRunId }) => !!scheduledRunId).length, 2);
  await archive(first.executionConversationId);
  assert.equal((await listTask(manualName)).conversationId, first.executionConversationId);
  const remade = await runTask(manual);
  assert.notEqual(remade.executionConversationId, first.executionConversationId);
  assert.equal((await listTask(manualName)).conversationId, remade.executionConversationId);

  const submitted = await json('/v1/conversations', { method: 'POST', status: 202, headers: key(),
    data: { modelId: 'mock-a/chat', content: 'A chat where reports will run.' } });
  await waitFor(async () => (await json(conversationPath(submitted.id))).messages.some(({ status }) => status === 'completed'));
  await json(conversationPath(submitted.id), { method: 'PATCH', data: { title: '定时任务原对话 ' + nameTag } });
  await showSidebar();
  await sidebar.getByRole('button', { name: '定时任务原对话 ' + nameTag, exact: true }).click();
  await page.getByRole('button', { name: '在此对话创建定时任务' }).click();
  await fillTask(chatName);
  await page.getByLabel('执行周期').selectOption('interval');
  assert.equal(await page.getByLabel('间隔（分钟）').inputValue(), '5');
  await page.getByRole('button', { name: '保存任务' }).click();
  await page.getByText('定时任务已创建', { exact: true }).waitFor();
  const chatTask = await listTask(chatName);
  assert.equal(chatTask.conversationId, submitted.id);
  assert.equal((await runTask(chatTask)).executionConversationId, submitted.id);
  await page.getByText('定时任务报告', { exact: true }).waitFor();
  await archive(submitted.id);
  const chatRemade = await runTask(chatTask);
  assert.notEqual(chatRemade.executionConversationId, submitted.id);
  assert.equal((await listTask(chatName)).conversationId, chatRemade.executionConversationId);
  await showTasks();
  await row(manualName).waitFor();
  await row(chatName).getByRole('button', { name: '打开对话' }).click();
  await page.getByRole('heading', { name: chatName, exact: true }).waitFor();
  await page.getByText('定时任务报告', { exact: true }).waitFor();
  await showTasks();
  const deleteTask = row(manualName).getByRole('button', { name: '删除', exact: true });
  await deleteTask.focus();
  await deleteTask.press('Enter');
  const confirmDelete = page.getByRole('dialog', { name: '删除定时任务' });
  await confirmDelete.getByRole('button', { name: '取消', exact: true }).waitFor();
  assert.equal(await confirmDelete.getByRole('button', { name: '取消', exact: true }).evaluate(el => document.activeElement === el), true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.textContent.trim() === '删除');
  await deleteTask.click();
  await page.route('**/v1/scheduled-tasks/' + manual.id, async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.abort('timedout');
  }, { times: 1 });
  await confirmDelete.getByRole('button', { name: '确认删除' }).click();
  await confirmDelete.getByRole('alert').waitFor();
  await confirmDelete.getByRole('button', { name: '确认删除' }).click();
  await confirmDelete.waitFor({ state: 'hidden' });
  await row(manualName).waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.textContent.trim() === '新建任务');
  console.log('PASS scheduled tasks from both entry points, calendar preview, RabbitMQ execution, archive replacement, links and deletion retry');
} finally {
  await browser.close();
}
