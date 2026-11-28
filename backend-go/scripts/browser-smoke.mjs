import assert from 'node:assert/strict';
import { chromium } from '../../node_modules/playwright/index.mjs';
import { localConfig } from './local-config.mjs';

const { origins } = localConfig(process.argv[2] ?? 'go');
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });

async function login(origin, role, viewport) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(origin);
  await page.getByRole('button', { name: '通过身份服务登录' }).click();
  await page.getByRole('button', { name: role }).click();
  await page.waitForURL(url => url.origin === origin && url.pathname !== '/auth/callback');
  return page;
}

try {
  const [admin, a, b] = await Promise.all([
    login(origins.admin, '所有者'),
    login(origins.user, '普通账号'),
    login(origins.user, '普通账号'),
  ]);
  await admin.getByRole('heading', { name: '账号', exact: true }).waitFor();
  await admin.getByText('owner@example.test', { exact: true }).first().waitFor();
  await b.getByText('实时同步', { exact: true }).waitFor();
  const create = a.waitForResponse(response => new URL(response.url()).pathname === '/v1/conversations' &&
    response.request().method() === 'POST');
  await a.getByRole('button', { name: '新建对话' }).click();
  const response = await create;
  assert.equal(response.status(), 201);
  const conversation = await response.json();
  const detail = b.waitForResponse(response => new URL(response.url()).pathname === '/v1/conversations/' + conversation.id);
  await b.getByRole('button', { name: conversation.title, exact: true }).first().click();
  assert.equal((await detail).status(), 200);
  await a.getByLabel('模型', { exact: true }).selectOption('mock-b/chat');
  await a.getByLabel('消息', { exact: true }).fill('Go local browser smoke');
  await a.getByRole('button', { name: '发送' }).click();
  const message = b.getByRole('log').locator('article.assistant p');
  await message.filter({ hasText: 'Mock B / mock-chat-v1' }).waitFor();
  await b.getByText('已完成', { exact: true }).waitFor();
  assert.match(await message.textContent(), /\| complete$/);
  console.log('Browser smoke passed: admin login and live conversation output in two independent user sessions.');
} finally {
  await browser.close();
}
