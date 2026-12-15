import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, root } from './local-config.mjs';

const target = localConfig('auth-test');
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const options = { ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } };

async function fitsHorizontally(locator, width) {
  await locator.waitFor();
  const bounds = await locator.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width, `Clipped at ${width}px: ${locator}`);
}

try {
  clearLoginLimits(target);
  const userPage = await browser.newPage(options);
  // Exercise the pointer fallback even when Chromium has native light dismiss.
  await userPage.addInitScript(() => { delete HTMLDialogElement.prototype.closedBy; });
  await userPage.route('**/v1/conversation-share-capabilities', route =>
    route.fulfill({ json: { enabled: true, maxMessages: 500, maxFiles: 20 } }));
  await userPage.route('**/v1/models', async (route) => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const payload = await response.json();
    payload.models = payload.models.map(model => ({
      ...model,
      name: '模型名称较长 · Language Model Edition 2026',
      billingQuote: { version: 'test', currency: 'CNY', input: '2.5', output: '10', cacheRead: '0.5', cacheWrite: '2.5' },
    }));
    await route.fulfill({ response, json: payload });
  });
  await userPage.goto(target.origins.user);
  const username = userPage.getByLabel('用户名', { exact: true });
  await username.waitFor();
  await userPage.addStyleTag({ content: 'input { transition: none !important; }' });
  for (const scheme of ['light', 'dark']) {
    await userPage.emulateMedia({ colorScheme: scheme });
    const contrast = await username.evaluate(el => {
      function luminance(color) {
        const [r, g, b] = color.match(/\d+/g).slice(0, 3).map(value => {
          const channel = Number(value) / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const { borderTopColor, backgroundColor } = getComputedStyle(el);
      const edge = luminance(borderTopColor);
      const fill = luminance(backgroundColor);
      return (Math.max(edge, fill) + 0.05) / (Math.min(edge, fill) + 0.05);
    });
    assert.ok(contrast >= 3, scheme + ' user login field boundary contrast');
  }
  await login(userPage, target, 'user');
  await userPage.getByRole('button', { name: /调用或创建技能/ }).click();
  await userPage.getByRole('listbox', { name: '可用技能' }).waitFor();
  const message = userPage.getByRole('textbox', { name: '消息' });
  await message.fill('验证窄屏发送位置');
  for (const width of [375, 390]) {
    await userPage.setViewportSize({ width, height: 844 });
    const send = userPage.getByRole('button', { name: '发送', exact: true });
    await fitsHorizontally(send, width);
    await send.click({ trial: true });
  }

  await userPage.setViewportSize(options.viewport);
  await userPage.unroute('**/v1/models');
  await userPage.reload();
  await message.fill('Share dialog fallback fixture');
  await userPage.getByRole('button', { name: '发送', exact: true }).click();
  await userPage.locator('.assistant .answer-markdown').first().waitFor();
  await userPage.getByRole('button', { name: '停止生成' }).waitFor({ state: 'hidden' });
  const shareTrigger = userPage.getByRole('button', { name: '分享会话', exact: true });
  await shareTrigger.click();
  const shareDialog = userPage.getByRole('dialog', { name: '分享会话' });
  const dialogTitle = await shareDialog.getByRole('heading').boundingBox();
  await userPage.mouse.move(dialogTitle.x + 8, dialogTitle.y + 8);
  await userPage.mouse.down();
  await userPage.mouse.move(2, 2);
  await userPage.mouse.up();
  assert.equal(await shareDialog.isVisible(), true, 'A drag from the dialog to its backdrop must retain the form');
  let releasePreview;
  const pendingPreview = new Promise(resolve => { releasePreview = resolve; });
  await userPage.route('**/shares/preview', async route => {
    await pendingPreview;
    await route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE' } } });
  });
  try {
    await shareDialog.getByRole('button', { name: '预览', exact: true }).click();
    await shareDialog.getByRole('button', { name: '正在预览…', exact: true }).waitFor();
    await userPage.mouse.click(2, 2);
    assert.equal(await shareDialog.isVisible(), true, 'A backdrop click must retain the pending share');
  } finally {
    releasePreview();
  }
  await shareDialog.getByRole('alert').waitFor();
  await userPage.mouse.click(2, 2);
  await shareDialog.waitFor({ state: 'hidden' });
  assert.equal(await shareTrigger.evaluate(el => document.activeElement === el), true);

  const admin = await browser.newPage(options);
  let settingsAttempts = 0;
  await admin.route('**/v1/admin/billing/settings', route => {
    settingsAttempts++;
    return settingsAttempts === 1
      ? route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE' } } })
      : route.continue();
  });
  const metrics = { requests: 1, completed: 1, failed: 0, timeouts: 0, cancelled: 0, successRate: 1, hitRate: null, durationMs: null, firstTokenMs: null };
  const summary = { ...metrics, sessions: 1, costUsd: 0.00000012, outputTokens: null, inputTokens: null,
    cacheHitTokens: null, cacheReported: 0, cacheKnownInputTokens: null, savingsUsd: null, priceReported: 1 };
  await admin.route('**/v1/admin/model-cache?**', route => {
    const day = new URL(route.request().url()).searchParams.get('from');
    return route.fulfill({ json: { summary, days: [{ day, ...metrics }], models: [], routes: [], items: [] } });
  });
  await login(admin, target, 'owner', { entry: '/billing-reconciliation', destination: '/billing-reconciliation' });
  const retry = admin.getByRole('button', { name: '刷新计费状态' });
  await admin.locator('.pilot-status [role="alert"]').waitFor();
  await retry.click();
  await admin.getByText('新请求计费', { exact: true }).waitFor();
  assert.equal(settingsAttempts, 2);

  await admin.getByRole('button', { name: '收起导航栏' }).click();
  await admin.setViewportSize({ width: 375, height: 844 });
  await admin.getByRole('button', { name: '打开菜单' }).click();
  const drawer = admin.getByRole('dialog', { name: '管理导航' });
  await drawer.getByRole('link', { name: '模型监测' }).click();
  await admin.getByRole('button', { name: '今天', exact: true }).click();
  for (const width of [375, 390]) {
    await admin.setViewportSize({ width, height: 844 });
    const chart = admin.locator('.monitoring-chart');
    await chart.locator('.chart-bar').waitFor();
    await admin.waitForFunction(() => {
      const chart = document.querySelector('.monitoring-chart').getBoundingClientRect();
      const bar = document.querySelector('.chart-bar').getBoundingClientRect();
      return bar.left >= chart.left && bar.right <= chart.right;
    });
  }
  await admin.getByRole('button', { name: '缓存命中率', exact: true }).click();
  await admin.locator('.chart-bar-group').focus();
  await admin.locator('.trend-tooltip-pill').getByText('无数据').waitFor();
  await admin.getByText('$0.00000012', { exact: true }).waitFor();

  const html = await readFile(new URL('../../frontend/user/dist/share.html', import.meta.url), 'utf8');
  const nginx = await readFile(new URL('../../deploy/docker/nginx/conversation-share.conf', import.meta.url), 'utf8');
  const policy = nginx.match(/Content-Security-Policy "([^"]+)"/)?.[1];
  assert.ok(policy, 'Sharing CSP is present');
  const share = await browser.newPage({ colorScheme: 'light' });
  await share.addInitScript(() => localStorage.setItem('personal-agent:color-scheme', 'dark'));
  const shareHost = 'https://share-ci.invalid';
  await share.route(shareHost + '/**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/s') return route.fulfill({ contentType: 'text/html', headers: { 'Content-Security-Policy': policy }, body: html });
    if (pathname === '/assets/theme-start.js') return route.fulfill({ contentType: 'application/javascript', path: root + 'frontend/user/dist' + pathname });
    await route.abort();
  });
  await share.goto(shareHost + '/s');
  assert.equal(await share.locator('meta[name="color-scheme"]').getAttribute('content'), 'dark');
  console.log('Passed billed mobile Composer, named mobile navigation, billing retry, narrow trend, field contrast, share dialog fallback, and early share theme under production CSP.');
} finally {
  await browser.close();
}
