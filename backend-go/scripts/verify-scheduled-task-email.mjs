import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, pgBin } from './local-config.mjs';

const target = localConfig('auth-test');
const { user: origin, mail } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const path = '/v1/scheduled-tasks';
const key = () => ({ 'Idempotency-Key': randomUUID() });
const sql = (statement) => execFileSync(pgBin() + '/psql', [target.dsn, '-v', 'ON_ERROR_STOP=1', '-Atc', statement], { encoding: 'utf8' }).trim();
const newContext = () => browser.newContext({ viewport: { width: 375, height: 740 }, ignoreHTTPSErrors: true });
const stack = (action) => execFileSync(process.execPath, [fileURLToPath(new URL('./stack.mjs', import.meta.url)), action, 'auth-test'], { stdio: 'inherit' });
const until = async (label, check) => {
  for (const end = Date.now() + 45_000; Date.now() < end; await delay(250)) {
    const result = await check();
    if (result) return result;
  }
  assert.fail('Timed out waiting for ' + label);
};

let smtpMode = 'drop';
let accepted = 0;
const sockets = new Set();
const relay = createServer((client) => {
  const upstream = createConnection(target.ports.smtp, '127.0.0.1');
  sockets.add(client);
  sockets.add(upstream);
  const mode = smtpMode;
  client.pipe(upstream);
  let data = false;
  upstream.setEncoding('utf8');
  let buffered = '';
  upstream.on('data', (chunk) => {
    buffered += chunk;
    let end;
    while ((end = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, end + 1);
      buffered = buffered.slice(end + 1);
      if (data && /^250 /.test(line)) {
        ++accepted;
        if (mode === 'drop') client.destroy();
        continue;
      }
      if (/^354 /.test(line)) data = true;
      client.write(line);
    }
  });
  upstream.on('error', () => client.destroy());
  upstream.on('close', () => { sockets.delete(upstream); if (!data || mode === 'drop') client.destroy(); });
  client.on('error', () => upstream.destroy());
  client.on('close', () => { sockets.delete(client); upstream.destroy(); });
});
await new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));

try {
  clearLoginLimits(target);
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  await login(await owner.newPage(), target, 'owner', { entry: '/mail', destination: '/mail' });
  const configureSMTP = (port = target.ports.smtp) => api(owner, origin, '/v1/admin/mail-settings', {
    method: 'PUT', data: { host: '127.0.0.1', port, encryption: 'none', username: '', from: 'agent@example.test' },
  });
  await configureSMTP();
  await api(owner, origin, '/v1/admin/mail-settings/test', { method: 'POST', data: { email: 'mailtest@example.test' } });
  const context = await newContext();
  const page = await context.newPage();
  await login(page, target, 'user');
  const json = async (url, options) => (await api(context, origin, url, options)).json();
  const suffix = randomUUID().slice(0, 8);
  const name = 'Private task ' + suffix;
  const instruction = 'Private instruction ' + suffix;
  const row = () => page.getByRole('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await page.getByRole('button', { name: '会话列表', exact: true }).click();
  await page.getByRole('dialog', { name: '对话列表' }).getByRole('button', { name: '定时任务', exact: true }).click();
  await page.getByRole('button', { name: '新建任务' }).click();
  await page.getByLabel('任务名称').fill(name);
  await page.getByLabel('任务说明').fill(instruction);
  const success = page.getByLabel('成功时发邮件');
  const failure = page.getByLabel('失败时发邮件');
  assert.equal(await success.isChecked(), false);
  assert.equal(await failure.isChecked(), false);
  await success.focus();
  await success.press('Space');
  await page.getByRole('button', { name: '保存任务' }).click();
  await row().waitFor();
  let task = (await json(path)).tasks.find((item) => item.name === name);
  assert.deepEqual(task.emailNotifications, { onSuccess: true, onFailure: false });
  await row().getByRole('button', { name: '编辑' }).click();
  await failure.check();
  assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
  const delayRefresh = async (route) => {
    if (route.request().method() === 'GET') await delay(300);
    await route.continue();
  };
  const taskListURL = (url) => url.pathname === path;
  await page.route(taskListURL, delayRefresh);
  await page.getByRole('button', { name: '保存任务' }).click();
  await page.waitForFunction(() => document.activeElement?.textContent.trim() === '编辑');
  await page.unroute(taskListURL, delayRefresh);
  const taskPath = path + '/' + task.id;
  const runs = taskPath + '/runs';
  const exact = (id) => json(runs + '/' + id);
  const entry = (id, taskID = task.id) => '/?task=' + taskID + '&run=' + id;
  const start = async (browserControl = false) => {
    if (!browserControl) return (await json(runs, { method: 'POST', status: 202, headers: key() })).runId;
    const response = page.waitForResponse((item) => item.url().endsWith(runs) && item.status() === 202);
    await row().getByRole('button', { name: '立即运行' }).click();
    return (await (await response).json()).runId;
  };
  const state = (id, status, delivery) => until(status + '/' + delivery, async () => {
    const run = await exact(id);
    return run.status === status && (delivery === null ? run.emailNotification === null : run.emailNotification?.status === delivery) ? run : null;
  });
  const update = async (options, modelId) => {
    task = (await json(path)).tasks.find(({ id }) => id === task.id);
    const { name, instruction, schedule, revision } = task;
    task = await json(taskPath, { method: 'PATCH', data: { name, instruction, schedule, revision,
      modelId: modelId ?? task.modelId, emailNotifications: options } });
    return task;
  };
  await update(undefined);
  assert.deepEqual(task.emailNotifications, { onSuccess: true, onFailure: true });

  const messages = async (id) => {
    const response = await fetch(mail + '/api/v1/search?query=' + encodeURIComponent('"' + id + '"'));
    assert.ok(response.ok);
    return (await response.json()).messages ?? [];
  };
  const mailFor = async (id, label) => {
    const [item] = await until('Mailpit ' + id, async () => {
      const matches = await messages(id);
      assert.ok(matches.length <= 1);
      return matches.length && matches;
    });
    assert.equal(item.To[0].Address, 'user@example.test');
    const email = await (await fetch(mail + '/api/v1/message/' + item.ID)).json();
    assert.ok(email.Text.includes(origin + entry(id)));
    assert.ok(email.Text.includes(label));
    assert.match(email.Text, /UTC/);
    assert.ok(![email.Subject, email.Text].some((text) => text.includes(suffix)));
    return email;
  };

  const first = await start(true);
  const completed = await state(first, 'succeeded', 'sent');
  assert.ok(completed.assistantMessageId);
  await mailFor(first, '执行成功');

  const oldPayload = { name: 'One-time ' + suffix, instruction, modelId: 'mock-a/chat',
    schedule: { type: 'once', timeZone: 'UTC', runAt: new Date(Date.now() + 3600_000).toISOString() } };
  const onceKey = key();
  const oldTask = await json(path, { method: 'POST', status: 201, headers: onceKey, data: oldPayload });
  assert.deepEqual(oldTask.emailNotifications, { onSuccess: false, onFailure: false });
  const oldTaskPath = path + '/' + oldTask.id;
  sql(`UPDATE scheduled_tasks SET next_at=clock_timestamp()-interval '1 second',
    spec=jsonb_set(spec,'{runAt}',to_jsonb(clock_timestamp()-interval '1 second')) WHERE id='${oldTask.id}'`);
  const once = await until('one-time schedule', async () => {
    const { runs } = await json(oldTaskPath + '/runs');
    return runs.find((run) => run.status === 'succeeded');
  });
  assert.equal(once.emailNotification, null);
  assert.deepEqual(await messages(once.id), []);
  oldPayload.schedule.runAt = new Date(Date.now() - 1000).toISOString();
  assert.equal((await json(path, { method: 'POST', headers: onceKey, data: oldPayload })).id, oldTask.id);
  await api(context, origin, oldTaskPath + '/runs/' + first, { status: 404 });
  await json(oldTaskPath, { method: 'DELETE' });


  await update({ onSuccess: false, onFailure: true }, 'nonexistent/chat');
  const failed = await start();
  assert.equal((await state(failed, 'failed', 'sent')).turnId, null);
  await mailFor(failed, '所选模型暂不可用');

  // Use an isolated priced version. The normal publisher sources prices from the external catalog.
  const baseVersion = sql('SELECT version_id FROM model_config_active');
  const paidVersion = randomUUID();
  sql(`BEGIN;
    INSERT INTO model_config_versions(id,providers,published_by,reason)
    SELECT '${paidVersion}',jsonb_agg(CASE WHEN p->>'id'='mock-b' THEN jsonb_set(p,'{models,0,billingPrice}',
      '{"currency":"CNY","usageFormat":"uncached","input":"1","output":"1","cacheRead":"0","cacheWrite":"0"}')
      ELSE p END ORDER BY n), 'local-owner','Scheduled email billing fixture'
    FROM model_config_versions v, jsonb_array_elements(v.providers) WITH ORDINALITY AS providers(p,n)
    WHERE v.id='${baseVersion}';
    UPDATE model_config_active SET version_id='${paidVersion}'; COMMIT;`);
  try {
    await update(undefined, 'mock-b/chat');
    const insufficient = await start();
    await state(insufficient, 'skipped', 'sent');
    await mailFor(insufficient, '余额不足');
    assert.equal(sql("SELECT state||':'||reason FROM billing_requests WHERE source_id='" + insufficient + "'"), 'waived:BILLING_INSUFFICIENT_FUNDS');
  } finally {
    sql(`UPDATE model_config_active SET version_id='${baseVersion}' WHERE version_id='${paidVersion}'`);
  }

  await update({ onSuccess: true, onFailure: false }, 'mock-a/chat');
  const revoked = await start();
  await until('active run', async () => (await exact(revoked)).status === 'running');
  await update({ onSuccess: false, onFailure: false });
  await update({ onSuccess: true, onFailure: false });
  await state(revoked, 'succeeded', null);
  assert.deepEqual(await messages(revoked), []);

  // Make the real first run older than the current history page.
  sql(`INSERT INTO scheduled_task_runs(id,task_id,trigger,deadline_at,idempotency_key,snapshot,status,finished_at)
    SELECT gen_random_uuid(),'${task.id}','manual',now(),'email-page-'||number,'{}','skipped',now()
    FROM generate_series(1,26) number`);
  assert.ok(!(await json(runs)).runs.some(({ id }) => id === first));
  const oldEntry = entry(first);
  const detail = (tab) => tab.getByRole('region', { name: '定时任务运行详情' });
  const showOld = async (tab) => {
    await detail(tab).getByText('邮件 · 邮件服务器已接收').waitFor();
    await detail(tab).getByRole('button', { name: '查看执行' }).waitFor();
  };
  const fresh = await newContext();
  await login(await fresh.newPage(), target, 'user', { entry: oldEntry });
  await showOld(fresh.pages()[0]);
  const linkPage = fresh.pages()[0];
  await detail(linkPage).getByRole('button', { name: '查看执行' }).click();
  await linkPage.getByText('定时任务报告', { exact: true }).first().waitFor();
  const createHere = linkPage.getByRole('button', { name: '在此对话创建定时任务' });
  await createHere.click();
  const modal = linkPage.getByRole('dialog', { name: '新建定时任务' });
  await modal.getByLabel('失败时发邮件').waitFor();
  await modal.getByLabel('失败时发邮件').check();
  await modal.getByLabel('任务名称').fill('Conversation email ' + suffix);
  await modal.getByLabel('任务说明').fill(instruction);
  await modal.getByRole('button', { name: '保存任务' }).click();
  await modal.waitFor({ state: 'hidden' });
  const chatTask = (await json(path)).tasks.find(({ name }) => name === 'Conversation email ' + suffix);
  assert.deepEqual(chatTask.emailNotifications, { onSuccess: false, onFailure: true });
  assert.equal(chatTask.conversationId, completed.executionConversationId);
  await json(path + '/' + chatTask.id, { method: 'DELETE' });

  sql("UPDATE accounts SET role='operator' WHERE id='local-user'");
  try {
    const promoted = await newContext();
    await login(await promoted.newPage(), target, 'user', { entry: oldEntry });
    await showOld(promoted.pages()[0]);
    await promoted.pages()[0].reload();
    await showOld(promoted.pages()[0]);
  } finally {
    sql("UPDATE accounts SET role='user' WHERE id='local-user'");
  }
  const outsider = await owner.newPage();
  await outsider.goto(origin + oldEntry);
  await detail(outsider).getByRole('alert').filter({ hasText: '找不到这次运行。' }).waitFor();
  await api(context, origin, runs + '/' + randomUUID(), { status: 404 });

  await configureSMTP(relay.address().port);
  const lost = await start();
  await state(lost, 'succeeded', 'unknown');
  await mailFor(lost, '执行成功');
  assert.equal(sql("SELECT attempts FROM scheduled_task_emails WHERE run_id='" + lost + "'"), '1');

  smtpMode = 'hold';
  const shutdown = await start();
  await until('Mailpit acceptance before API shutdown', () => accepted === 2);
  assert.equal(sql("SELECT status FROM scheduled_task_emails WHERE run_id='" + shutdown + "'"), 'sending');
  stack('stop');
  stack('start');
  clearLoginLimits(target);
  const recovered = await newContext();
  const recoveredPage = await recovered.newPage();
  await login(recoveredPage, target, 'user', { entry: entry(shutdown) });
  await detail(recoveredPage).getByText('邮件 · 投递结果未知').waitFor();
  assert.equal(sql("SELECT attempts FROM scheduled_task_emails WHERE run_id='" + shutdown + "'"), '1');
  assert.equal(accepted, 2);
  await login(await owner.newPage(), target, 'owner', { entry: '/mail', destination: '/mail' });
  await configureSMTP();

  await api(recovered, origin, taskPath, { method: 'DELETE' });
  await detail(recoveredPage).getByRole('alert').filter({ hasText: '找不到这次运行。' }).waitFor();
  assert.deepEqual((await (await api(recovered, origin, runs)).json()).runs, []);
  console.log('PASS Web email controls, RabbitMQ success/model failure/insufficient funds, Mailpit privacy, revoked snapshots, paginated old links and ownership, lost SMTP receipt and shutdown recovery');
} finally {
  for (const socket of sockets) socket.destroy();
  relay.close();
  await browser.close();
}
