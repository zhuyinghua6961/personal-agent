import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const root = '/v1/conversations';
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = () => browser.newContext({ ignoreHTTPSErrors: true });
const expected = { markdown: /^# 中文经营简报/u, docx: /^PK\x03\x04/, pdf: /^%PDF-/, xlsx: /^PK\x03\x04/ };

try {
  clearLoginLimits(target);
  const context = await device();
  const outsider = await device();
  const page = await context.newPage();
  await login(page, target, 'user');
  await login(await outsider.newPage(), target, 'operator', { entry: '/accounts', destination: '/accounts' });
  const { exportFormats } = await (await api(context, user, root)).json();
  assert.ok(exportFormats.includes('markdown'));
  const composer = page.getByRole('textbox', { name: '消息' });
  await composer.fill('export-fixture markdown ' + randomUUID());
  const first = page.waitForResponse((res) => new URL(res.url()).pathname === root && res.request().method() === 'POST');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const { id, assistantMessageId, turnId } = await (await first).json();
  const base = root + '/' + id;
  const assistant = (messageId) => page.locator('#message-' + messageId);
  const getDetail = async () => (await api(context, user, base)).json();
  async function verifyArtifact(messageId, expectedFormat) {
    const card = assistant(messageId).getByRole('list', { name: '生成的文件' });
    await card.waitFor({ timeout: 45000 });
    const link = card.getByRole('link');
    const href = await link.getAttribute('href');
    assert.ok(href.startsWith(base + '/files/'));
    const response = await api(context, user, href);
    assert.match(response.headers()['content-disposition'], /^attachment/);
    assert.match((await response.body()).toString(expectedFormat === 'markdown' ? 'utf8' : 'latin1'), expected[expectedFormat]);
    const message = (await getDetail()).messages.find(({ id }) => id === messageId);
    assert.equal(message.export.status, 'completed');
    assert.doesNotMatch(message.content, /我不能直接生成可下载的文件/u);
    assert.deepEqual(message.artifacts.map(({ format, id }) => [format, id]), [[expectedFormat, href.split('/').at(-1)]]);
    const { files } = await (await api(context, user, base + '/files')).json();
    assert.equal(files.find(({ id }) => href.endsWith('/' + id))?.messageId, messageId);
    return href;
  }
  const firstHref = await verifyArtifact(assistantMessageId, 'markdown');
  await api(outsider, user, firstHref, { status: 404 });
  const reload = await context.newPage();
  await reload.goto(user);
  const title = (await getDetail()).conversation.title;
  await reload.getByRole('navigation', { name: '云端对话' }).getByRole('button', { name: title, exact: true }).click();
  await reload.locator('#message-' + assistantMessageId).getByRole('link', { name: /\.md/ }).waitFor();
  for (const format of exportFormats.filter((format) => format !== 'markdown')) {
    const response = await api(context, user, base + '/turns', {
      method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
      data: { modelId: 'mock-a/chat', content: 'export-fixture ' + format + ' ' + randomUUID(), export: { format } },
    });
    await verifyArtifact((await response.json()).assistantMessageId, format);
  }
  if (exportFormats.includes('xlsx')) {
    const csv = '订单号,金额\n' + Array.from({ length: 36 }, (_, i) => String(i + 1).padStart(4, '0') + ',42\n').join('');
    const source = await context.request.post(user + '/v1/attachments/drafts', {
      headers: { Origin: user, 'Idempotency-Key': randomUUID() },
      multipart: { file: { name: '订单.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) } },
    });
    assert.equal(source.status(), 201, await source.text());
    const { id: sourceId } = await source.json();
    const headers = { 'Idempotency-Key': randomUUID() };
    const data = { modelId: 'mock-a/chat', content: '把订单 CSV 的前 35 行导出为 Excel', attachmentIds: [sourceId],
      export: { format: 'xlsx', table: { attachment: 1, firstRow: 1, lastRow: 35, firstColumn: 1, lastColumn: 2 } } };
    const request = await (await api(context, user, base + '/turns', { method: 'POST', status: 202, headers, data })).json();
    await verifyArtifact(request.assistantMessageId, 'xlsx');
    const replay = await (await api(context, user, base + '/turns', { method: 'POST', status: 202, headers, data })).json();
    assert.deepEqual(replay, request);
    await api(context, user, base + '/turns', { method: 'POST', status: 409, headers,
      data: { ...data, export: { ...data.export, table: { ...data.export.table, lastRow: 36 } } } });
  }
  await api(context, user, base + '/turns', {
    method: 'POST', status: 422, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: 'cross-conversation or missing source', export: { format: 'markdown', sourceMessageId: randomUUID() } },
  });
  const exportPost = page.waitForResponse((res) => new URL(res.url()).pathname === base + '/turns' && res.request().method() === 'POST');
  await assistant(assistantMessageId).getByRole('combobox', { name: '导出此回复' }).selectOption('markdown');
  const historical = (await (await exportPost).json()).assistantMessageId;
  const historicalHref = await verifyArtifact(historical, 'markdown');
  const original = await api(context, user, firstHref);
  const exported = await api(context, user, historicalHref);
  assert.deepEqual(await original.body(), await exported.body());
  await api(context, user, firstHref, { method: 'DELETE', status: 204 });
  await assistant(assistantMessageId).getByRole('list', { name: '生成的文件' }).waitFor({ state: 'hidden' });
  await api(context, user, firstHref, { status: 404 });
  assert.ok(turnId);
  const uploaded = await context.request.post(user + '/v1/attachments/drafts', {
    headers: { Origin: user, 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: '导出来源.txt', mimeType: 'text/plain', buffer: Buffer.from('附件来源一。') } },
  });
  assert.equal(uploaded.status(), 201, await uploaded.text());
  const { id: attachmentId } = await uploaded.json();
  const ordinary = await api(context, user, base + '/turns', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: '读取这份附件并回答。', attachmentIds: [attachmentId] },
  });
  const ordinaryMessage = (await ordinary.json()).assistantMessageId;
  await assistant(ordinaryMessage).locator('.turn-overview[data-status="completed"]').waitFor();
  await api(context, user, base + '/files/' + attachmentId, { method: 'DELETE', status: 204 });
  await api(context, user, base + '/turns', {
    method: 'POST', status: 422, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: '导出已失去来源的回复', export: { format: 'markdown', sourceMessageId: ordinaryMessage } },
  });
  console.log('Document export creation, formats, message delivery, history, authenticated download, historical export and deletion passed.');
} finally {
  await browser.close();
}
