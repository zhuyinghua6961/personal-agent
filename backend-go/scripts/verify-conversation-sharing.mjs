import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const origin = target.origins.user;
const settingsPath = '/v1/admin/conversation-share-settings';
const publicPath = '/v1/public/conversation-share';
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const contextOptions = { ignoreHTTPSErrors: true };
const admin = await browser.newContext(contextOptions);
const author = await browser.newContext({ ...contextOptions, viewport: { width: 390, height: 800 } });
const visitor = await browser.newContext(contextOptions);
let original;

const tokenHeaders = (url) => ({ Authorization: 'Bearer ' + new URL(url).hash.slice(1) });
const shareRequest = (url, path = publicPath) => visitor.request.get(origin + path, {
  headers: tokenHeaders(url), maxRedirects: 0,
});
async function configure(enabled, revision) {
  return (await api(admin, origin, settingsPath, { method: 'PUT', data: { enabled, baseUrl: origin, revision } })).json();
}

try {
  clearLoginLimits(target);
  const adminPage = await admin.newPage();
  await login(adminPage, target, 'owner', { entry: '/conversation-sharing', destination: '/conversation-sharing' });
  original = await (await api(admin, origin, settingsPath)).json();
  await adminPage.getByRole('textbox', { name: 'Base URL' }).fill(origin);
  await adminPage.getByRole('checkbox', { name: '启用会话分享' }).setChecked(true);
  await adminPage.getByRole('button', { name: '保存设置' }).click();
  await adminPage.getByText('会话分享设置已保存。').waitFor();

  const page = await author.newPage();
  await login(page, target, 'user');
  const prompt = '会话分享回归 ' + randomUUID().slice(0, 8);
  const reply = page.getByRole('log');
  await page.getByRole('textbox', { name: '消息' }).fill(prompt);
  const submitted = page.waitForResponse((response) => response.url() === origin + '/v1/conversations'
    && response.request().method() === 'POST' && response.status() === 202);
  await page.getByRole('button', { name: '发送' }).click();
  await reply.getByText(prompt, { exact: true }).waitFor();
  const { id: conversationId } = await (await submitted).json();
  const root = '/v1/conversations/' + conversationId;
  const shares = root + '/shares';
  await reply.getByRole('article', { name: '助手回答' }).locator('.turn-process[data-state="completed"]').waitFor();
  const detail = await (await api(author, origin, root)).json();
  const userMessage = detail.messages.find(({ role }) => role === 'user');

  const idLabel = `sessionID：${conversationId.slice(0, 8)}…`;
  const idButton = page.getByRole('button', { name: idLabel, exact: true });
  const idText = idButton.getByText(idLabel, { exact: true });
  await idText.waitFor({ state: 'visible' });
  assert.ok(await idText.evaluate((label) => {
    const text = label.getBoundingClientRect();
    const button = label.closest('button').getBoundingClientRect();
    return text.left >= button.left && text.right <= button.right && label.scrollWidth <= label.clientWidth;
  }), 'The session ID label should fit inside its button');
  await idButton.click();
  assert.equal(await page.getByLabel('完整会话 ID').inputValue(), conversationId);
  await page.keyboard.press('Escape');
  await idButton.evaluate((button) => { if (document.activeElement !== button) throw new Error('Focus did not return'); });

  async function upload(name, contents) {
    const response = await author.request.post(origin + root + '/files', {
      headers: { Origin: origin },
      multipart: { file: { name, mimeType: 'text/plain', buffer: Buffer.from(contents) } },
    });
    assert.equal(response.status(), 201, await response.text());
    return response.json();
  }
  const chosen = await upload('delivery.txt', 'delivery contents');
  await upload('internal.txt', 'internal contents');

  await page.getByRole('button', { name: '分享会话' }).click();
  const select = page.getByRole('dialog', { name: '分享会话' });
  await select.getByLabel('分享标题').fill('会话分享验收');
  await select.getByLabel('自定义').check();
  await select.getByRole('searchbox').fill('不会匹配');
  await select.getByText('没有符合条件的消息。').waitFor();
  assert.match(await select.locator('.share-count').innerText(), /已选 2 条消息/);
  await select.getByRole('searchbox').clear();
  await select.getByRole('button', { name: '展开', exact: true }).click();
  const assistantChoice = select.locator('.share-turn-messages').getByRole('checkbox', { name: /^助手/ });
  await assistantChoice.uncheck();
  assert.match(await select.locator('.share-count').innerText(), /已选 1 条消息/);
  await assistantChoice.check();
  assert.equal(await select.getByLabel('分享所选文件').isChecked(), false);
  await select.getByLabel('分享所选文件').check();
  await select.getByLabel(/delivery\.txt/).check();
  await select.getByRole('button', { name: '预览', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '预览分享' });
  await preview.getByRole('heading', { name: '会话分享验收' }).waitFor();
  assert.equal(await preview.getByText('internal.txt').count(), 0);
  await preview.getByRole('button', { name: '生成链接' }).click();
  const url = await page.getByLabel('只读分享链接').inputValue();
  assert.match(url, /\/s#[0-9a-f-]+\.[A-Za-z0-9_-]{43}$/);

  const publicPage = await visitor.newPage();
  const response = await publicPage.goto(url);
  assert.equal(response.status(), 200);
  await publicPage.getByRole('heading', { name: '会话分享验收' }).waitFor();
  await publicPage.getByText(prompt, { exact: true }).waitFor();
  assert.deepEqual(await publicPage.locator('.shared-role').allTextContents(), ['用户', '助手']);
  assert.equal(await publicPage.getByText('internal.txt').count(), 0);
  const download = publicPage.waitForEvent('download');
  await publicPage.getByRole('button', { name: '下载 delivery.txt' }).click();
  assert.equal((await download).suggestedFilename(), 'delivery.txt');
  const file = await shareRequest(url, publicPath + '/files/1');
  assert.equal(file.status(), 200);
  assert.equal(file.headers()['content-type'], 'application/octet-stream');
  assert.equal(await file.text(), 'delivery contents');
  assert.equal((await shareRequest(url, publicPath + '/files/2')).status(), 404);
  assert.equal((await shareRequest(url, root)).status(), 401);
  assert.equal((await visitor.request.get(origin + publicPath)).status(), 404);
  const wrongOrigin = await visitor.request.get(origin + publicPath, {
    headers: { ...tokenHeaders(url), Origin: 'https://other.example.test' },
  });
  assert.equal(wrongOrigin.status(), 404);

  const selection = { title: '另一份分享', days: 1, messageIds: [userMessage.id], fileIds: [chosen.id] };
  await api(author, origin, shares + '/preview', { method: 'POST', status: 400,
    data: { ...selection, messageIds: [randomUUID()] } });
  const { previewProof } = await (await api(author, origin, shares + '/preview', { method: 'POST', data: selection })).json();
  const request = { ...selection, previewProof, idempotencyKey: randomUUID() };
  const [first, second] = await Promise.all([
    author.request.post(origin + shares, { headers: { Origin: origin }, data: request }),
    author.request.post(origin + shares, { headers: { Origin: origin }, data: request }),
  ]);
  assert.deepEqual([first.status(), second.status()].sort(), [200, 201]);
  const independent = await first.json();
  assert.equal(independent.id, (await second.json()).id);
  await api(author, origin, root + '/files/' + chosen.id, { method: 'DELETE', status: 204 });
  const afterDelete = await shareRequest(independent.url);
  assert.equal(afterDelete.status(), 200);
  assert.deepEqual((await afterDelete.json()).files, []);
  assert.equal((await shareRequest(independent.url, publicPath + '/files/1')).status(), 404);
  await api(author, origin, shares, { method: 'POST', data: { ...request, idempotencyKey: randomUUID() }, status: 409 });

  await page.getByRole('button', { name: '管理分享' }).click();
  const record = page.getByRole('dialog', { name: '管理分享' }).getByRole('listitem').filter({ hasText: '会话分享验收' });
  await record.getByRole('button', { name: '撤销', exact: true }).click();
  await record.getByRole('button', { name: '确认撤销' }).click();
  await record.getByText(/已撤销/).waitFor();
  assert.equal((await shareRequest(url)).status(), 404);
  assert.equal((await shareRequest(independent.url)).status(), 200);
  await publicPage.reload();
  await publicPage.getByRole('heading', { name: '此分享已不可用' }).waitFor();

  const enabled = await (await api(admin, origin, settingsPath)).json();
  const disabled = await configure(false, enabled.revision);
  assert.equal((await shareRequest(independent.url)).status(), 404);
  await configure(true, disabled.revision);
  assert.equal((await shareRequest(independent.url)).status(), 404);
  console.log('PASS admin setup, mobile selection, anonymous access, file isolation, concurrent idempotency, deletion and revocation');
} finally {
  if (original) {
    const current = await (await api(admin, origin, settingsPath)).json();
    await api(admin, origin, settingsPath, { method: 'PUT', data: {
      enabled: original.enabled, baseUrl: original.baseUrl, revision: current.revision,
    } });
  }
  await browser.close();
}
