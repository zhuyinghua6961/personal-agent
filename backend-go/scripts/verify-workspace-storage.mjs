import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, localPassword } from './local-config.mjs';

const target = localConfig('auth-test');
const { user, mail } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = (width = 1280) => browser.newContext({ viewport: { width, height: 844 }, ignoreHTTPSErrors: true });
const username = 'workspace-' + randomUUID().slice(0, 8);
const email = username + '@example.test';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQLw/+DwADqwHx7rEa1AAAAABJRU5ErkJggg==', 'base64');
const image = (name) => ({ name, mimeType: 'image/png', buffer: png });
const accountMenu = (page) => page.getByRole('button', { name: '账号菜单' });

async function verifyToggle(page, label, value) {
  const input = page.getByLabel(label, { exact: true });
  assert.equal(await input.getAttribute('type'), 'password');
  await page.getByRole('button', { name: '显示' + label, exact: true }).click();
  assert.equal(await input.getAttribute('type'), 'text');
  assert.equal(await input.inputValue(), value);
  await page.getByRole('button', { name: '隐藏' + label, exact: true }).click();
  assert.equal(await input.getAttribute('type'), 'password');
  assert.equal(await input.inputValue(), value);
}

async function registrationCode() {
  for (let attempt = 0; attempt < 30; attempt++) {
    const { messages } = await (await fetch(mail + '/api/v1/messages')).json();
    const message = messages.find((item) => item.Subject.includes('注册账号') && item.To.some(({ Address }) => Address === email));
    if (message) {
      const { Text } = await (await fetch(mail + '/api/v1/message/' + message.ID)).json();
      return Text.match(/\b[0-9]{6}\b/)[0];
    }
    await delay(150);
  }
  throw new Error('Registration code not delivered');
}

async function waitForImage(locator) {
  await locator.waitFor();
  const handle = await locator.elementHandle();
  await locator.page().waitForFunction((image) => image.complete && image.naturalWidth > 0, handle);
}

try {
  clearLoginLimits(target);
  const admin = await device();
  await login(await admin.newPage(), target, 'owner', { destination: '/accounts' });
  await api(admin, user, '/v1/admin/mail-settings', { method: 'PUT', data: {
    host: '127.0.0.1', port: target.ports.smtp, encryption: 'none', username: '', from: 'agent@example.test',
  } });

  const first = await device();
  const page = await first.newPage();
  await page.goto(user + '/register');
  const mismatch = 'Different-password-42!';
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('邮箱', { exact: true }).fill(email);
  await page.getByRole('button', { name: '发送验证码' }).click();
  const code = await registrationCode();
  await page.getByLabel('邮箱验证码').fill(code);
  await page.getByLabel('密码', { exact: true }).fill(localPassword);
  await page.getByLabel('确认密码', { exact: true }).fill(mismatch);
  let registrationPosts = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/v1/account/register/confirm')) registrationPosts++;
  });
  await verifyToggle(page, '密码', localPassword);
  await verifyToggle(page, '确认密码', mismatch);
  await page.getByRole('button', { name: '注册账号', exact: true }).click();
  await page.getByText('两次输入的密码不一致').waitFor();
  assert.equal(await page.getByLabel('用户名').inputValue(), username);
  assert.equal(await page.getByLabel('邮箱', { exact: true }).inputValue(), email);
  assert.equal(await page.getByLabel('邮箱验证码').inputValue(), code);
  assert.equal(registrationPosts, 0);
  await page.getByLabel('确认密码', { exact: true }).fill(localPassword);
  await page.getByRole('button', { name: '注册账号', exact: true }).click();
  await page.getByText('注册成功，请登录。').waitFor();
  assert.equal(registrationPosts, 1);
  await login(page, target, username, { beforeSubmit: (loginPage) => verifyToggle(loginPage, '密码', localPassword) });

  const second = await device(390);
  const mobile = await second.newPage();
  await login(mobile, target, username);
  const outsider = await device();
  await login(await outsider.newPage(), target, 'user');
  assert.notEqual((await first.cookies(user))[0].value, (await second.cookies(user))[0].value);
  await accountMenu(page).getByText(username).waitFor();
  assert.equal(await accountMenu(page).locator('img').count(), 0);
  await accountMenu(page).click();
  await page.getByRole('button', { name: '编辑资料' }).click();
  const dialog = page.getByRole('dialog', { name: '编辑资料' });
  const nickname = '资料验收 ' + username;
  await dialog.getByLabel('昵称').fill(nickname);
  await dialog.getByRole('button', { name: '保存昵称' }).click();
  await dialog.getByText('昵称已保存。').waitFor();
  await dialog.getByLabel('上传头像').setInputFiles({ name: 'fake.png', mimeType: 'image/png', buffer: Buffer.from('<svg/>') });
  await dialog.getByRole('alert').waitFor();
  const oversized = await first.request.put(user + '/v1/profile/avatar', {
    headers: { Origin: user },
    multipart: { file: { ...image('oversized.png'), buffer: Buffer.alloc(5 * 1024 ** 2 + 1) } },
  });
  assert.equal(oversized.status(), 413);
  await dialog.getByLabel('上传头像').setInputFiles(image('avatar.png'));
  await dialog.getByText('头像已保存。').waitFor();
  await waitForImage(dialog.locator('img'));
  const oldAvatar = await dialog.locator('img').getAttribute('src');
  await dialog.getByLabel('更换头像').setInputFiles(image('replacement.png'));
  await page.waitForFunction((old) => document.querySelector('dialog img')?.getAttribute('src') !== old, oldAvatar);
  await dialog.getByText('头像已保存。').waitFor();
  const avatar = await dialog.locator('img').getAttribute('src');
  assert.notEqual(oldAvatar, avatar);
  await api(first, user, oldAvatar, { status: 404 });
  await api(outsider, user, avatar, { status: 404 });
  await dialog.getByRole('button', { name: '关闭资料' }).click();
  await mobile.reload();
  await mobile.getByRole('button', { name: '会话列表' }).click();
  await accountMenu(mobile).getByText(nickname).waitFor();
  await waitForImage(accountMenu(mobile).locator('img'));
  assert.equal(await accountMenu(mobile).locator('img').getAttribute('src'), avatar);
  console.log('Passed registration confirmation, password toggles, avatar validation/replacement and independent profile sessions');

  const questions = ['第一个问题 ' + username, '第二个问题 ' + username];
  const listing = page.waitForResponse((res) => /\/v1\/conversations\/[\w-]+\/files$/.test(res.url()) && res.request().method() === 'GET');
  await page.getByRole('button', { name: '新建对话' }).click();
  const uploadResponse = page.waitForResponse((res) => new URL(res.url()).pathname === '/v1/attachments/drafts' && res.request().method() === 'POST');
  await page.getByLabel('选择附件').setInputFiles(image('预览.png'));
  const uploaded = await uploadResponse;
  assert.equal(uploaded.status(), 201, await uploaded.text());
  const { id } = await uploaded.json();
  await page.getByRole('textbox', { name: '消息' }).fill(questions[0]);
  await page.getByRole('button', { name: '发送' }).click();
  const response = await listing;
  const filePath = new URL(response.url()).pathname;
  const conversationPath = filePath.slice(0, -'/files'.length);
  await page.getByText('此对话暂无生成文件。').waitFor();
  const fileTab = page.getByRole('tabpanel', { name: '文件' });
  await page.route(user + filePath, async (route) => {
    await delay(200);
    await route.fulfill({ status: 503 });
  }, { times: 1 });
  await fileTab.getByRole('button', { name: '刷新文件列表' }).click();
  await fileTab.getByText('正在加载文件…').waitFor();
  await fileTab.getByText('无法加载文件列表，请重试。').waitFor();
  await fileTab.getByRole('button', { name: '刷新文件列表' }).click();
  await page.getByText('此对话暂无生成文件。').waitFor();
  const file = filePath + '/' + id;
  await fileTab.getByText(png.length + ' B', { exact: true }).waitFor();
  await fileTab.getByRole('button', { name: '预览 预览.png' }).click();
  await waitForImage(fileTab.getByRole('img', { name: '预览.png' }));
  const download = page.waitForEvent('download');
  await fileTab.getByRole('link', { name: '下载 预览.png' }).click();
  const received = await download;
  assert.equal(received.suggestedFilename(), '预览.png');
  assert.deepEqual(await readFile(await received.path()), png);
  await api(outsider, user, filePath, { status: 404 });
  await api(outsider, user, file + '?inline=1', { status: 404 });
  await api(outsider, user, file, { method: 'DELETE', status: 404 });
  const forbiddenUpload = await outsider.request.post(user + filePath, {
    headers: { Origin: user }, multipart: { file: image('outsider.png') },
  });
  assert.equal(forbiddenUpload.status(), 404);
  const transferred = await second.request.get(user + file);
  assert.deepEqual(await transferred.body(), png);

  const title = (await (await api(first, user, conversationPath)).json()).conversation.title;
  await page.getByRole('tab', { name: '问题' }).click();
  const questionPanel = page.getByRole('tabpanel', { name: '问题' });
  await questionPanel.getByRole('button', { name: questions[0], exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('.message-status[data-status="queued"], .message-status[data-status="generating"]'));
  await page.getByRole('textbox', { name: '消息' }).fill(questions[1]);
  await page.getByRole('button', { name: '发送' }).click();
  await questionPanel.getByRole('button', { name: questions[1], exact: true }).waitFor();
  assert.deepEqual(await page.locator('.question-list button').allTextContents(), questions);
  await questionPanel.getByRole('button', { name: questions[0], exact: true }).click();
  const highlight = page.locator('.messages .user[data-highlighted="true"]');
  assert.match(await highlight.innerText(), new RegExp(questions[0]));
  await page.waitForFunction(() => document.activeElement?.matches('.messages .user[data-highlighted="true"]'));
  await highlight.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '收起对话侧栏' }).click();
  await page.getByRole('tab', { name: '问题' }).waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '对话侧栏' }).click();

  await mobile.getByRole('navigation', { name: '云端对话' }).getByRole('button', { name: title, exact: true }).click();
  await mobile.getByRole('textbox', { name: '消息' }).waitFor();
  await mobile.getByRole('button', { name: '对话侧栏' }).click();
  await mobile.getByRole('tab', { name: '问题' }).click();
  await mobile.getByRole('tabpanel', { name: '问题' }).getByRole('button', { name: questions[0], exact: true }).click();
  await mobile.getByRole('tab', { name: '问题' }).waitFor({ state: 'hidden' });
  await mobile.getByRole('textbox', { name: '消息' }).fill('390px 输入验证');
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390);
  await mobile.getByRole('button', { name: '会话列表' }).click();
  await mobile.getByRole('button', { name: '收起会话列表' }).click();
  await mobile.getByRole('textbox', { name: '消息' }).waitFor();

  const other = await api(first, user, '/v1/conversations', {
    method: 'POST', headers: { 'Idempotency-Key': randomUUID() }, status: 202,
    data: { content: username + ' 另一对话', modelId: await page.getByLabel('模型', { exact: true }).inputValue() },
  });
  const { id: otherId } = await other.json();
  await api(first, user, '/v1/conversations/' + otherId + '/files/' + id, { status: 404 });
  const history = page.getByRole('navigation', { name: '云端对话' });
  await history.getByRole('button', { name: username + ' 另一对话', exact: true }).click();
  await questionPanel.getByRole('button', { name: username + ' 另一对话' }).waitFor();
  await page.getByRole('tab', { name: '文件' }).click();
  await page.getByText('此对话暂无上传文件。').waitFor();
  await history.getByRole('button', { name: title, exact: true }).click();
  await fileTab.getByRole('button', { name: '删除 预览.png' }).click();
  await page.getByText('此对话暂无上传文件。').waitFor();
  await api(first, user, file, { status: 404 });
  console.log('Passed attachment upload, preview, byte-for-byte download, account/conversation isolation, delete, question focus and 390px drawers');
} finally {
  await browser.close();
}
