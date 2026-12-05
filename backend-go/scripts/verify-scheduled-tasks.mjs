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

try {
  clearLoginLimits(target);
  const context = await browser.newContext({ viewport: { width: 375, height: 720 }, ignoreHTTPSErrors: true, timezoneId: 'Asia/Shanghai' });
  const page = await context.newPage();
  await login(page, target, 'user');
  const json = async (path, options) => (await api(context, origin, path, options)).json();
  const submitted = await json('/v1/conversations', { method: 'POST', status: 202,
    headers: { 'Idempotency-Key': randomUUID() }, data: { modelId: 'mock-a/chat', content: 'Scheduled report destination' } });
  await page.getByRole('button', { name: '定时任务', exact: true }).click();
  await page.getByRole('button', { name: '新建任务' }).click();
  await page.getByLabel('任务名称').fill('定时自动化验收');
  await page.getByLabel('任务说明').fill('Explain why the sky is blue.');
  await page.getByLabel('执行周期').selectOption('cron');
  await page.getByLabel('交付对话').selectOption(submitted.id);
  await page.getByRole('button', { name: '预览执行时间' }).click();
  await page.getByRole('list', { name: '未来执行时间' }).waitFor();
  await page.getByRole('button', { name: '保存任务' }).click();
  const task = page.getByRole('article').filter({ hasText: '定时自动化验收' });
  await task.getByRole('button', { name: '暂停' }).click();
  await task.getByRole('button', { name: '恢复' }).waitFor();
  await task.getByRole('button', { name: '立即运行' }).click();
  await task.getByRole('button', { name: '查看报告' }).waitFor({ timeout: 45000 });
  await task.getByRole('button', { name: '查看报告' }).click();
  await page.getByText('定时任务报告', { exact: true }).waitFor();
  const { tasks } = await json(prefix);
  const created = tasks.find(({ name }) => name === '定时自动化验收');
  assert.equal(created.state, 'paused');
  const { runs } = await json(prefix + '/' + created.id + '/runs');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'succeeded');
  assert.equal(runs[0].deliveryStatus, 'delivered');
  assert.equal((await json('/v1/conversations/' + submitted.id)).messages.filter(({ scheduledRunId }) => !!scheduledRunId).length, 1);
  const bounds = await page.evaluate(() => ({ viewport: innerWidth, body: document.body.scrollWidth }));
  assert.ok(bounds.body <= bounds.viewport, 'mobile page overflows horizontally');
  await delay(100);
  console.log('PASS scheduled tasks through the mobile browser, RabbitMQ, the conversation Worker and report delivery');
} finally {
  await browser.close();
}
