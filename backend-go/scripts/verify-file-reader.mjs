import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const browserType = process.env.FILE_READER_WEBKIT === '1' ? webkit : chromium;
const browser = await browserType.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = (width) => browser.newContext({ viewport: { width, height: 840 }, ignoreHTTPSErrors: true });
const fixture = (name) => readFile(new URL('fixtures/' + name, import.meta.url));

try {
  clearLoginLimits(target);
  const desktop = await device(1280);
  const page = await desktop.newPage();
  page.on('pageerror', (error) => console.error(error));
  await login(page, target, 'user');
  const modelPicker = page.getByRole('combobox', { name: '模型' });
  await modelPicker.locator('option[value="mock-a/chat"]').waitFor({ state: 'attached' });
  const modelId = 'mock-a/chat';
  const conversationPath = '/v1/conversations';
  const pdfName = '原文件阅读.pdf';
  const pdfBytes = await fixture('documents/text-layer.pdf');
  const draftResponse = await desktop.request.post(user + '/v1/attachments/drafts', {
    headers: { Origin: user, 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: pdfName, mimeType: 'application/pdf', buffer: pdfBytes } },
  });
  assert.equal(draftResponse.status(), 201, await draftResponse.text());
  const draft = await draftResponse.json();
  const title = '文件阅读器 ' + randomUUID().slice(0, 8);
  const conversation = await (await api(desktop, user, conversationPath, {
    status: 202, method: 'POST', headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId, content: title, attachmentIds: [draft.id] },
  })).json();
  const base = conversationPath + '/' + conversation.id + '/files';
  async function upload(name, buffer, mimeType = 'application/octet-stream') {
    const response = await desktop.request.post(user + base, {
      headers: { Origin: user }, multipart: { file: { name, mimeType, buffer } },
    });
    assert.equal(response.status(), 201, await response.text());
    return response.json();
  }
  const word = await upload('退款政策.docx', await fixture('attachment-qa/refund-new.docx'));
  const excel = await upload('订单.xlsx', await fixture('attachment-qa/orders.xlsx'));
  const broken = await upload('损坏.pdf', Buffer.from('%PDF-1.4\ntruncated'), 'application/pdf');
  const legacy = await upload('历史文件.xls', Buffer.from('legacy'));

  const pdfPath = base + '/' + draft.id;
  const range = await api(desktop, user, pdfPath + '/preview/pdf', {
    headers: { Range: 'bytes=0-15' }, status: 206,
  });
  assert.equal(range.headers()['content-range'], 'bytes 0-15/' + pdfBytes.length);
  assert.deepEqual(await range.body(), pdfBytes.subarray(0, 16));
  for (const rangeValue of ['bytes=-12', 'bytes=16-']) {
    const partial = await api(desktop, user, pdfPath + '/preview/pdf', { headers: { Range: rangeValue }, status: 206 });
    assert.deepEqual(await partial.body(), pdfBytes.subarray(rangeValue === 'bytes=-12' ? -12 : 16));
  }
  await api(desktop, user, pdfPath + '/preview/pdf', { headers: { Range: 'bytes=900000-' }, status: 416 });
  assert.deepEqual(await (await api(desktop, user, pdfPath)).body(), pdfBytes);
  const outsider = await device(1280);
  await login(await outsider.newPage(), target, 'operator', { entry: '/accounts', destination: '/accounts' });
  await api(outsider, user, pdfPath + '/preview/pdf', { status: 404 });
  await api(outsider, user, base + '/' + word.id + '/preview/pdf', { status: 404 });
  await api(outsider, user, base + '/' + excel.id + '/preview/workbook?row=1&column=1', { status: 404 });
  await api(desktop, user, base + '/' + legacy.id + '/preview/pdf', { status: 415 });
  const wordPath = base + '/' + word.id + '/preview/pdf';
  const wordPDF = await api(desktop, user, wordPath);
  assert.equal(wordPDF.headers()['content-type'], 'application/pdf');
  assert.match((await wordPDF.body()).toString('latin1'), /^%PDF-/);
  const cachedRange = await api(desktop, user, wordPath, { status: 206, headers: { Range: 'bytes=0-4' } });
  assert.equal((await cachedRange.body()).toString(), '%PDF-');

  await page.getByRole('navigation', { name: '云端对话' }).getByRole('button', { name: title, exact: true }).click();
  const fileButton = page.getByRole('list', { name: '本轮附件' }).getByRole('button', { name: pdfName, exact: true });
  await fileButton.click();
  const reader = page.locator('#file-reader');
  await reader.getByRole('button', { name: '下一页' }).waitFor();
  await reader.getByText('First page: Atlas mission notes', { exact: true }).waitFor();
  const pageNumber = reader.getByRole('spinbutton', { name: '跳转到页码' });
  await pageNumber.fill('3');
  await pageNumber.press('Enter');
  await reader.getByText('Third page: Harbor checkpoint', { exact: true }).waitFor();
  assert.equal(await pageNumber.inputValue(), '3');
  await reader.getByRole('button', { name: '搜索文档' }).click();
  const search = reader.getByRole('searchbox');
  await search.fill('Harbor');
  await reader.getByText('1 / 1', { exact: true }).waitFor();
  await search.press('Escape');
  assert.equal(await search.isVisible(), false);
  await reader.getByRole('button', { name: '关闭预览' }).press('Escape');
  await reader.waitFor({ state: 'hidden' });
  assert.equal(await fileButton.evaluate((element) => element === document.activeElement), true);
  await page.getByRole('list', { name: '本轮附件' }).getByRole('link', { name: '下载 ' + pdfName }).waitFor();

  const mobile = await device(375);
  const phone = await mobile.newPage();
  phone.on('pageerror', (error) => console.error(error));
  await login(phone, target, 'user', { entry: '/?conversation=' + conversation.id });
  const sidebar = phone.getByRole('dialog', { name: '对话侧栏' });
  await phone.getByRole('button', { name: '对话侧栏', exact: true }).click();
  const sheetButton = sidebar.getByRole('button', { name: excel.name, exact: true });
  await sheetButton.click();
  const mobileReader = phone.getByRole('dialog', { name: excel.name });
  await mobileReader.getByRole('button', { name: 'Orders', exact: true }).waitFor();
  const archive = mobileReader.getByRole('button', { name: 'Archive', exact: true });
  await archive.click();
  await mobileReader.getByRole('table', { name: 'Archive', exact: true }).waitFor();
  const address = mobileReader.getByRole('button', { name: /^A2 / });
  await address.click();
  assert.equal(await address.getAttribute('aria-pressed'), 'true');
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 375);
  await phone.goBack();
  await mobileReader.waitFor({ state: 'hidden' });
  await sheetButton.waitFor();
  assert.equal(await sheetButton.evaluate((element) => element === document.activeElement), true);

  await sidebar.getByRole('button', { name: word.name, exact: true }).click();
  const wordReader = phone.getByRole('dialog', { name: word.name });
  await wordReader.getByRole('button', { name: '搜索文档' }).waitFor();
  assert.equal(await wordReader.getByRole('link', { name: '下载原件' }).getAttribute('download'), word.name);
  await wordReader.getByRole('button', { name: '返回上一界面' }).click();
  await sidebar.getByRole('button', { name: broken.name, exact: true }).click();
  const failed = phone.getByRole('dialog', { name: broken.name });
  await failed.getByRole('alert').getByText('无法加载预览。请重试，或下载原件。').waitFor();
  const retryResponse = phone.waitForResponse((response) => response.url().endsWith('/' + broken.id + '/preview/pdf'));
  await failed.getByRole('button', { name: '重新加载' }).click();
  assert.equal((await retryResponse).status(), 200);
  await failed.getByRole('alert').waitFor();
  await failed.getByRole('button', { name: '返回上一界面' }).click();
  await sidebar.getByRole('button', { name: legacy.name, exact: true }).click();
  const unsupported = phone.getByRole('dialog', { name: legacy.name });
  await unsupported.getByText('此格式暂不支持预览。可以下载原件查看。').waitFor();
  assert.equal(await unsupported.getByRole('link', { name: '下载原件' }).getAttribute('download'), legacy.name);
  console.log('PASS PDF ranges, ownership, desktop search and focus, Word conversion, mobile sheet switching, back, retry and fallback.');
} finally {
  await browser.close();
}
