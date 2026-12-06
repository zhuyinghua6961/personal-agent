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
  console.log('QQ settings browser flow passed');
} finally {
  await browser.close();
}
