import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, pgBin } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = (width = 1280) => browser.newContext({ viewport: { width, height: 840 }, ignoreHTTPSErrors: true });
const fixture = (name) => readFile(new URL('fixtures/documents/' + name, import.meta.url));
const sql = (command) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-c', command]);
const unique = randomUUID().slice(0, 8);

try {
  clearLoginLimits(target);
  const owner = await device();
  const page = await owner.newPage();
  await login(page, target, 'user');
  const outsider = await device();
  await login(await outsider.newPage(), target, 'owner', { destination: '/accounts' });
  const model = await page.getByRole('combobox', { name: '模型' }).inputValue();
  assert.ok(model);
  const title = '文档验收 ' + unique;
  const fixtures = [];
  const createConversation = async (content) => {
    const turns = await (await api(owner, user, '/v1/conversations', {
      method: 'POST', headers: { 'Idempotency-Key': randomUUID() }, status: 202, data: { content, modelId: model },
    })).json();
    fixtures.push(turns);
    return turns.id;
  };
  const id = await createConversation(title);
  const root = '/v1/conversations/' + id;
  const paths = root + '/files';
  const panel = page.getByRole('tabpanel', { name: '文件' });
  const row = (name) => panel.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) });
  const json = async (...args) => (await api(...args)).json();
  const documentPath = ({ id }) => paths + '/' + id + '/document';
  await page.getByRole('navigation', { name: '云端对话' }).getByRole('button', { name: title, exact: true }).click();
  await panel.getByText('此对话暂无上传文件。').waitFor();

  async function upload(name, mimeType, buffer) {
    const uploaded = await owner.request.post(user + paths, {
      headers: { Origin: user }, multipart: { file: { name, mimeType, buffer } },
    });
    assert.equal(uploaded.status(), 201, await uploaded.text());
    const file = await uploaded.json();
    assert.equal(file.document.status, 'queued');
    await panel.getByRole('button', { name: '刷新文件列表' }).click();
    return file;
  }
  async function open(name) {
    await row(name).getByText('可预览', { exact: true }).waitFor();
    await row(name).getByRole('button', { name: '预览 ' + name, exact: true }).click();
    return panel.getByRole('region', { name: '文档预览 ' + name });
  }

  const pdfName = '原始页码.pdf';
  const pdfBytes = await fixture('text-layer.pdf');
  const askWithPDF = async (name, buffer) => {
    const response = await owner.request.post(user + '/v1/attachments/drafts', {
      headers: { Origin: user, 'Idempotency-Key': randomUUID() },
      multipart: { file: { name, mimeType: 'application/pdf', buffer } },
    });
    assert.equal(response.status(), 201, await response.text());
    const attachment = await response.json();
    const turn = await json(owner, user, '/v1/conversations', {
      method: 'POST', headers: { 'Idempotency-Key': randomUUID() }, status: 202,
      data: { content: 'document-context ' + unique + ' What is on page three?', modelId: model, attachmentIds: [attachment.id] },
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const { messages } = await json(owner, user, '/v1/conversations/' + turn.id);
      const answer = messages.find(({ id }) => id === turn.assistantMessageId);
      if (answer?.status === 'completed' || answer?.status === 'failed') return answer;
      await delay(250);
    }
    assert.fail('PDF question did not finish');
  };
  const answer = await askWithPDF('读取内容.pdf', pdfBytes);
  assert.equal(answer.status, 'completed', JSON.stringify(answer.error));
  assert.match(answer.content, /Harbor checkpoint/);
  const unreadable = await askWithPDF('不可读取.pdf', await fixture('encrypted.pdf'));
  assert.equal(unreadable.status, 'completed', JSON.stringify(unreadable.error));
  assert.ok(unreadable.steps.some(({ errorCode }) => errorCode === 'ATTACHMENT_CONTEXT_UNAVAILABLE'));
  const pdf = await upload(pdfName, 'application/pdf', pdfBytes);
  const pdfPath = documentPath(pdf);
  const pdfPreview = await open(pdfName);
  await pdfPreview.getByText('First page: Atlas mission notes').waitFor();
  await pdfPreview.getByRole('button', { name: '下一页', exact: true }).click();
  await pdfPreview.getByText('此页没有可提取的文本。').waitFor();
  await pdfPreview.getByRole('spinbutton', { name: '页码' }).fill('3');
  await pdfPreview.getByRole('button', { name: '跳转' }).click();
  await pdfPreview.getByText('Third page: Harbor checkpoint').waitFor();
  assert.equal(await pdfPreview.locator('article').getAttribute('data-source-id'), 'p3-1');
  await owner.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: user });
  await pdfPreview.getByRole('button', { name: '复制来源链接 第 3 页' }).click();
  await pdfPreview.getByText('来源链接已复制。').waitFor();
  const deepLink = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(new URL(deepLink).searchParams.get('source'), 'p3-1');
  await page.getByRole('button', { name: '收起对话侧栏' }).click();
  const desktopLink = await owner.newPage();
  await desktopLink.goto(deepLink);
  await desktopLink.locator('article[data-source-id="p3-1"][data-targeted="true"]').getByText('Third page: Harbor checkpoint').waitFor();
  assert.equal(await desktopLink.evaluate(() => localStorage.getItem('personal-agent:details-open')), 'false');
  await desktopLink.close();
  await page.getByRole('button', { name: '对话侧栏', exact: true }).click();
  const mobile = await device(390);
  const linked = await mobile.newPage();
  await login(linked, target, 'user', { entry: new URL(deepLink).search });
  const located = linked.locator('article[data-source-id="p3-1"][data-targeted="true"]');
  await located.getByText('Third page: Harbor checkpoint').waitFor();
  assert.equal(await linked.evaluate(() => document.documentElement.scrollWidth), 390);
  const meta = await json(owner, user, pdfPath);
  assert.deepEqual(meta, { kind: 'pdf', status: 'ready', pageCount: 3, segmentCount: 2 });
  const first = await json(owner, user, pdfPath + '/segments?limit=1');
  const last = await json(owner, user, pdfPath + '/segments?limit=1&after=' + first.nextAfter);
  assert.equal(first.segments[0].page, 1);
  assert.equal(last.segments[0].page, 3);
  assert.equal(last.nextAfter, null);
  assert.deepEqual(await json(owner, user, pdfPath + '/segments/p3-1'), { segment: last.segments[0] });
  assert.deepEqual(await json(owner, user, pdfPath + '/segments?page=2'), { segments: [], nextAfter: null });
  assert.deepEqual(await (await owner.request.get(user + paths + '/' + pdf.id)).body(), pdfBytes);

  const txt = await upload('分段.txt', 'text/plain', Buffer.from('\ufeff首段\r\n第二行\r\n\r\n末段'));
  const txtPreview = await open('分段.txt');
  await txtPreview.getByText('第 1–2 行').waitFor();
  await txtPreview.getByRole('button', { name: '下一段', exact: true }).click();
  await txtPreview.getByText('末段', { exact: true }).waitFor();
  assert.equal((await json(owner, user, documentPath(txt) + '/segments/l4-1')).segment.lineStart, 4);
  const md = await upload('原文.md', 'text/markdown', Buffer.from('# 标题\n\n**Markdown 原文**\n\n<script>example</script>'));
  const mdPreview = await open('原文.md');
  await mdPreview.getByRole('spinbutton', { name: '段落编号' }).fill('3');
  await mdPreview.getByRole('button', { name: '跳转' }).click();
  await mdPreview.getByText('<script>example</script>', { exact: true }).waitFor();
  assert.equal(await mdPreview.locator('script').count(), 0);
  assert.equal((await json(owner, user, documentPath(md) + '/segments/l3-1')).segment.text, '**Markdown 原文**');

  const image = await owner.request.post(user + paths, {
    headers: { Origin: user },
    multipart: { file: {
      name: '图片.txt', mimeType: 'text/plain',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQLw/+DwADqwHx7rEa1AAAAABJRU5ErkJggg==', 'base64'),
    } },
  });
  assert.equal(image.status(), 201);
  assert.equal((await image.json()).document, undefined);
  await panel.getByRole('button', { name: '刷新文件列表' }).click();
  await row('图片.txt').getByRole('button', { name: '预览 图片.txt' }).click();
  await row('图片.txt').getByRole('img', { name: '图片.txt' }).waitFor();

  for (const [name, bytes, code, message] of [
    ['扫描件.pdf', await fixture('scan.pdf'), 'PDF_NO_TEXT', 'PDF 没有可提取的文本层，可能是扫描件。'],
    ['加密.pdf', await fixture('encrypted.pdf'), 'PDF_ENCRYPTED', 'PDF 已加密，请上传解密后的文件。'],
    ['损坏.pdf', Buffer.from('%PDF-1.4\ntruncated'), 'PDF_INVALID', 'PDF 已损坏或格式无效。'],
  ]) {
    const file = await upload(name, 'application/pdf', bytes);
    await row(name).getByText(message, { exact: true }).waitFor();
    assert.equal((await json(owner, user, documentPath(file))).errorCode, code);
    await api(owner, user, documentPath(file) + '/segments', { status: 409 });
    if (code === 'PDF_INVALID') {
      const retried = page.waitForResponse((response) =>
        response.url() === user + documentPath(file) && response.request().method() === 'POST');
      await row(name).getByRole('button', { name: '重试解析' }).click();
      assert.equal((await retried).status(), 202);
      await row(name).getByText(message, { exact: true }).waitFor();
    }
  }

  // Keep the stored bytes while reproducing an attachment created before document extraction.
  sql(`DELETE FROM attachment_documents WHERE attachment_id='${txt.id}'`);
  await panel.getByRole('button', { name: '刷新文件列表' }).click();
  await row('分段.txt').getByText('未解析', { exact: true }).waitFor();
  await row('分段.txt').getByRole('button', { name: '解析文档' }).click();
  await row('分段.txt').getByText('可预览', { exact: true }).waitFor();
  const textPath = documentPath(txt);
  assert.deepEqual(await json(owner, user, textPath + '/segments/l4-1'), {
    segment: { ordinal: 2, sourceId: 'l4-1', text: '末段', lineStart: 4, lineEnd: 4 },
  });
  for (const endpoint of [pdfPath, pdfPath + '/segments', pdfPath + '/segments/p3-1']) {
    await api(outsider, user, endpoint, { status: 404 });
  }
  await api(outsider, user, pdfPath, { method: 'POST', status: 404 });
  const another = await createConversation('另一对话 ' + unique);
  await api(owner, user, '/v1/conversations/' + another + '/files/' + pdf.id + '/document/segments/p3-1', { status: 404 });
  await api(owner, user, root, { method: 'PATCH', data: { archived: true } });
  assert.equal((await json(owner, user, pdfPath + '/segments/p3-1')).segment.page, 3);
  await api(owner, user, paths + '/' + pdf.id, { method: 'DELETE', status: 204 });
  await api(owner, user, pdfPath + '/segments/p3-1', { status: 404 });
  // Drain our fixture turns before the next suite snapshots this account's event cursor.
  await Promise.all(fixtures.map(async ({ id, assistantMessageId }) => {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const { messages } = await json(owner, user, '/v1/conversations/' + id);
      const status = messages.find(({ id }) => id === assistantMessageId)?.status;
      if (status === 'completed' || status === 'failed') return;
      await delay(250);
    }
    assert.fail('Fixture turn did not finish for conversation ' + id);
  }));
  console.log('Passed real PDF, TXT, and Markdown upload, page/line/source navigation, mobile deep link, legacy parse, failure/retry, access isolation, archive, download, and delete');
} finally {
  await browser.close();
}
