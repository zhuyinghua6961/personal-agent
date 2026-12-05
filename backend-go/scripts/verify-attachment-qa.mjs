import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login, setBuiltinFixtureKey } from './app-login-fixture.mjs';
import { localConfig, pgBin } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const session = (width = 1280) => browser.newContext({ viewport: { width, height: 840 },
  ignoreHTTPSErrors: true, timezoneId: 'Asia/Shanghai' });
const root = '/v1/admin/model-config';
const conv = '/v1/conversations';
const reader = await session();
const owner = await session();
const mobile = await session(390);
const page = await reader.newPage();
const admin = await owner.newPage();
const phone = await mobile.newPage();
const fixture = (name) => readFile(new URL('fixtures/attachment-qa/' + name, import.meta.url));
const json = async (context, path, options) => (await api(context, user, path, options)).json();
const sql = (command) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-c', command]);
const specifications = {
  'refund-old.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'refund-new.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'orders.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'settled.csv': 'text/csv',
  'orders.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'error.png': 'image/png',
};

async function attach(name) {
  const response = await reader.request.post(user + '/v1/attachments/drafts', {
    headers: { Origin: user, 'Idempotency-Key': randomUUID() },
    multipart: { file: { name, mimeType: specifications[name], buffer: await fixture(name) } },
  });
  assert.equal(response.status(), 201, await response.text());
  return (await response.json()).id;
}

async function ask(content, names = [], key = randomUUID()) {
  const attachmentIds = await Promise.all(names.map(attach));
  return json(reader, conv, { method: 'POST', status: 202, headers: { 'Idempotency-Key': key },
    data: { content, modelId: 'mock-a/chat', attachmentIds, timeZone: 'Asia/Shanghai' } });
}

async function answer(turn) {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const detail = await json(reader, conv + '/' + turn.id);
    const message = detail.messages.find(({ id }) => id === turn.assistantMessageId);
    if (message?.status === 'completed' || message?.status === 'failed') {
      assert.equal(message.status, 'completed', JSON.stringify(message.error));
      assert.doesNotMatch(message.content, /夹具缺少证据/, JSON.stringify(message.steps));
      return message;
    }
    await delay(150);
  }
  assert.fail('Turn did not finish');
}

function links(message) {
  return Array.from(message.content.matchAll(/\]\((\/\?[^)]+)\)/g), ([, path]) => path);
}

function completed(message, kind) {
  return message.steps.filter((step) => step.kind === kind && step.status === 'completed');
}

clearLoginLimits(target);
let baseline;
let active;
try {
  await login(admin, target, 'owner', { entry: '/models', destination: '/models' });
  await login(page, target, 'user');
  await login(phone, target, 'user');
  baseline = await json(owner, root);
  active = baseline.activeVersionId;
  const clean = (providers) => providers.map(({ hasApiKey: _, ...provider }) => provider);
  const visionId = 'qa-vision-' + randomUUID().slice(0, 8);
  const providers = clean(baseline.activeConfig.providers).map((provider) => {
    const models = provider.models.map(({ intentPriority: _, ...model }) => model);
    if (provider.id === 'mock-b') {
      const chat = models.find(({ id }) => id === 'chat');
      chat.intentPriority = 1;
      models.push({ id: visionId, upstreamModel: visionId, name: '视觉模拟模型',
        enabled: true, chatEnabled: false, visionPriority: 1 });
    }
    return { ...provider, models };
  });
  const draft = await json(owner, root + '/draft', { method: 'PUT', data: { revision: baseline.draft.revision, providers } });
  const publish = (status) => json(owner, root + '/publish', { method: 'POST', status,
    data: { revision: draft.revision, expectedActiveVersionId: active, reason: 'Attachment QA fixture' } });
  assert.equal((await publish(422)).error.code, 'MODEL_VISION_UNVERIFIED');
  const modelId = 'mock-b/' + visionId;
  const probe = await json(owner, root + '/draft/tests', { method: 'POST',
    data: { revision: draft.revision, modelId, vision: true } });
  assert.equal(probe.ok, true, JSON.stringify(probe));
  active = (await publish(201)).versionId;
  assert.ok(!(await json(reader, '/v1/models')).models.some(({ id }) => id === modelId));
  await setBuiltinFixtureKey(owner, user);

  const textBox = page.getByRole('textbox', { name: '消息' });
  const screenshot = await fixture('error.png');
  const upload = page.waitForResponse((response) => response.url() === user + '/v1/attachments/drafts' && response.request().method() === 'POST');
  const canceled = await textBox.evaluate((element, data) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([new Uint8Array(data)], 'error.png', { type: 'image/png' }));
    return !element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, [...screenshot]);
  assert.equal(canceled, true, 'Composer consumed pasted image');
  const uploaded = await upload;
  assert.equal(uploaded.status(), 201, await uploaded.text());
  await page.getByText('待发送', { exact: true }).waitFor();
  await textBox.fill('qa-screen 截图里的报错字段和错误码是什么？');
  await page.getByRole('combobox', { name: '模型' }).selectOption('mock-a/chat');
  const submitted = page.waitForResponse((response) => response.url() === user + conv && response.request().method() === 'POST');
  await textBox.press('Enter');
  const screenshotAnswer = await answer(await (await submitted).json());
  assert.match(screenshotAnswer.content, /左下方.*E-4017/);
  assert.equal(completed(screenshotAnswer, 'vision')[0].activity.visualModel, '视觉模拟模型');
  assert.equal(completed(screenshotAnswer, 'ocr').length, 1);
  assert.equal(screenshotAnswer.modelId, 'mock-a/chat');
  const screenshotLink = links(screenshotAnswer)[0];
  await page.goto(user + screenshotLink);
  await page.locator('article[data-targeted="true"]').getByText('Error code: E-4017', { exact: false }).waitFor();

  const word = await answer(await ask('qa-word Compare refund policy for standard purchases', ['refund-old.docx', 'refund-new.docx']));
  assert.match(word.content, /14 天.*30 天/);
  const [old, next] = links(word);
  for (const [href, days] of [[old, 14], [next, 30]]) {
    await page.goto(user + href);
    const source = page.locator('article[data-targeted="true"]');
    await source.getByText(`Refund requests are accepted within ${days} days of purchase.`, { exact: true }).waitFor();
    await source.getByText('Refunds › Standard orders', { exact: true }).waitFor();
  }
  await page.reload();
  await page.locator('article[data-targeted="true"]').getByText('within 30 days', { exact: false }).waitFor();

  const table = await answer(await ask('qa-reconcile 按 Order 对账，比较 Amount CNY', ['orders.xlsx', 'settled.csv']));
  assert.match(table.content, /差额 0\.3 元.*重复键 1，空值 1，无效数字 1，缺少保存结果 1/);
  assert.match(completed(table, 'tool')[0].activity.sourceRange, /orders.xlsx.*Orders.*settled.csv|settled.csv.*orders.xlsx.*Orders/);
  const [cell, otherCell, row] = links(table);
  for (const [href, address] of [[cell, 'B2'], [otherCell, 'B3']]) {
    await phone.goto(user + href);
    const targetCell = phone.locator(`[data-cell="${address}"][data-targeted="true"]`);
    await targetCell.waitFor();
    await phone.waitForFunction((value) => document.activeElement?.getAttribute('data-cell') === value, address);
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 390);
    await phone.keyboard.press('Escape');
    await phone.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '对话侧栏');
  }
  await page.goto(user + row);
  await page.locator('article[data-targeted="true"]').getByText('CSV 第 2 行', { exact: true }).waitFor();

  const chart = await answer(await ask('qa-slide 第 7 页图表支持标题吗？', ['orders.pptx']));
  assert.match(chart.content, /二月 18、三月 13.*不成立/);
  assert.equal(completed(chart, 'vision')[0].activity.visualModel, undefined);
  const chartLink = links(chart)[0];
  await page.goto(user + chartLink);
  await page.locator('article[data-targeted="true"]').getByText('Orders rose every month', { exact: true }).waitFor();
  await page.getByRole('button', { name: '查看第 7 页图像' }).press('Enter');
  await page.waitForFunction(() => Array.from(document.images)
    .some((image) => image.alt === 'orders.pptx 第 7 页' && image.complete && image.naturalWidth > 0));
  const chartPath = new URL(chartLink, user).searchParams;
  await api(owner, user, `${conv}/${chartPath.get('conversation')}/files/${chartPath.get('attachment')}/document/slide-image?page=7`, { status: 404 });
  const layout = await answer(await ask('qa-slide-layout 第 7 页图表的位置', ['orders.pptx']));
  assert.equal(completed(layout, 'vision')[0].activity.page, 7);
  assert.equal(completed(layout, 'vision')[0].activity.visualModel, '视觉模拟模型');

  const result = await answer(await ask('qa-math 199.90 元买 3 件打 85 折，并换算纽约 2027 年 1 月 5 日 09:00'));
  assert.match(result.content, /509\.75 元.*2027-01-05T22:00:00\+08:00/);
  assert.deepEqual(completed(result, 'tool').map(({ activity }) => activity.tool), ['calculator', 'timezone_convert']);
  const dst = await answer(await ask('qa-dst 纽约 2027 年 11 月 7 日 01:30 换算到北京'));
  assert.match(dst.content, /确认第一次或第二次/);
  assert.ok(dst.steps.some(({ errorCode }) => errorCode === 'TOOL_LOCAL_TIME_REPEATED'));
  const ambiguity = await answer(await ask('qa-clarify 比较金额，但列和币种未指定'));
  assert.match(ambiguity.content, /确认.*列.*币种/);
  assert.equal(ambiguity.steps.filter(({ kind }) => kind === 'tool').length, 0);

  const fixedTurnKey = randomUUID();
  sql(`CREATE FUNCTION qa_turn_clock() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN IF NEW.idempotency_key = ''${fixedTurnKey}'' THEN
    NEW.queued_at = ''2027-01-04 18:15:00+00''; END IF; RETURN NEW; END';
    CREATE TRIGGER qa_turn_clock BEFORE INSERT ON conversation_turns FOR EACH ROW EXECUTE FUNCTION qa_turn_clock()`);
  try {
    const today = await answer(await ask('qa-today 明天是几号？', [], fixedTurnKey));
    assert.match(today.content, /2027-01-06/);
  } finally {
    sql('DROP TRIGGER qa_turn_clock ON conversation_turns; DROP FUNCTION qa_turn_clock()');
  }

  console.log('Passed screenshot paste, verified vision and OCR, Word citations, Excel/CSV reconciliation and keyboard focus, PPT chart and rendering, fixed-clock arithmetic and dates, DST and ambiguity');
} finally {
  try {
    if (baseline) {
      if (active !== baseline.activeVersionId) {
        await json(owner, root + '/rollback', { method: 'POST', status: 201,
          data: { expectedActiveVersionId: active, targetVersionId: baseline.activeVersionId, reason: 'Restore attachment QA fixtures' } });
      }
      const { draft } = await json(owner, root);
      await json(owner, root + '/draft', { method: 'PUT', data: {
        revision: draft.revision, providers: baseline.draft.providers.map(({ hasApiKey: _, ...provider }) => provider),
      } });
    }
  } finally {
    await browser.close();
  }
}
