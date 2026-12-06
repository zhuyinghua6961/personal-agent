import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const path = '/v1/profile/im/qq';
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 375, height: 667 } });
const page = await context.newPage();
try {
  clearLoginLimits(target);
  await login(page, target, 'user');
  const response = await api(context, target.origins.user, path);
  assert.deepEqual(await response.json(), { available: true, binding: null });

  let binding = null;
  await page.route('**' + path, async (route) => {
    const request = route.request();
    if (request.method() === 'PUT') {
      const submitted = request.postDataJSON();
      assert.equal(submitted.appId, '123456789');
      assert.ok(submitted.modelId);
      if (!binding) {
        assert.equal(submitted.appSecret, 'fixture-secret');
        assert.equal(submitted.enabled, true);
      } else {
        assert.equal(submitted.appSecret, undefined);
        assert.equal(submitted.revision, binding.revision);
      }
      binding = { appId: submitted.appId, modelId: submitted.modelId, enabled: submitted.enabled,
        revision: (binding?.revision ?? 0) + 1, id: 'test-id', status: submitted.enabled ? 'connected' : 'paused' };
    }
    if (request.method() === 'DELETE') {
      assert.equal(request.postDataJSON().id, binding.id);
      binding = null;
    }
    await route.fulfill({ json: { available: true, binding } });
  });
  const menu = page.getByRole('button', { name: '账号菜单' });
  if (!await menu.isVisible()) await page.getByRole('button', { name: '会话列表', exact: true }).click();
  await menu.click();
  await page.getByRole('button', { name: 'IM 接入', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'IM 接入' });
  const id = dialog.getByLabel('AppID');
  const secret = dialog.getByLabel('AppSecret');
  await id.fill('123456789');
  await secret.fill('fixture-secret');
  await dialog.getByRole('button', { name: '绑定 QQ 机器人' }).click();
  await dialog.getByText('已连接', { exact: true }).waitFor();
  assert.equal(await secret.inputValue(), '');
  assert.equal(await id.getAttribute('readonly'), '');
  await dialog.getByRole('button', { name: '暂停', exact: true }).click();
  await dialog.getByText('已暂停', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '启用', exact: true }).click();
  await dialog.getByText('已连接', { exact: true }).waitFor();
  await dialog.getByRole('button', { name: '解除绑定', exact: true }).click();
  await dialog.getByRole('button', { name: '确认解除绑定', exact: true }).click();
  await dialog.getByText('未绑定', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await menu.evaluate((element) => document.activeElement === element), true);
  const sessionsPath = path + '/sessions';
  const listResponse = await api(context, target.origins.user, sessionsPath);
  assert.deepEqual(await listResponse.json(), { sessions: [], next: null });
  const sessionId = 'c47936da-93b7-4dca-9915-3fb32545a8ec';
  await page.route('**' + sessionsPath, (route) => route.fulfill({
    json: { sessions: [{ id: sessionId, kind: 'direct', updatedAt: null }], next: null },
  }));
  let viewAllowed = false;
  await page.route('**' + sessionsPath + '/' + sessionId, (route) => route.fulfill({
    json: { allowed: viewAllowed, older: null, messages: viewAllowed
      ? [{ text: '来自 QQ 的消息', speaker: '用户', position: 1, at: null }] : [] },
  }));
  if (!await page.getByRole('button', { name: 'QQ 会话', exact: true }).isVisible()) {
    await page.getByRole('button', { name: '会话列表', exact: true }).click();
  }
  await page.getByRole('button', { name: 'QQ 会话', exact: true }).click();
  await page.getByRole('button', { name: 'QQ 单聊 c47936da' }).click();
  await page.getByText(/请在 QQ 单聊中发送/).waitFor();
  viewAllowed = true;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.getByText('来自 QQ 的消息', { exact: true }).waitFor();
  viewAllowed = false;
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.getByText(/请在 QQ 单聊中发送/).waitFor();
  assert.equal(await page.getByText('来自 QQ 的消息', { exact: true }).count(), 0);
  console.log('QQ settings and session history browser flow passed');
} finally {
  await browser.close();
}
