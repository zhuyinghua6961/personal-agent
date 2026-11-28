import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../../node_modules/playwright/index.mjs';
import { captchaAnswer, submitLogin } from '../../deploy/local/login-form.mjs';
import { accessToken } from './oidc.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('go-test');
const { origins } = target;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const root = '/v1/admin/model-config';
const provider = 'e2e-' + Date.now();
const baseUrl = origins.mock + '/a/v1';
const mockKey = 'local-mock-key';
const snapshots = process.env.LOCAL_CONSOLE_SCREENSHOTS;

async function tab(viewport) {
  const page = await (await browser.newContext({ viewport })).newPage();
  page.setDefaultTimeout(15_000);
  return page;
}

async function destination(page, origin, path) {
  await page.waitForURL(url => url.origin === origin && url.pathname === path);
}

async function snapshot(page, name) {
  if (snapshots) await page.screenshot({ path: join(tmpdir(), 'personal-agent-' + name + '.png') });
}

async function request(token, path, status, body, method = 'POST') {
  const headers = { Authorization: 'Bearer ' + token };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(origins.backend + path, { headers, ...(body && { method, body: JSON.stringify(body) }) });
  const result = await response.json();
  assert.equal(response.status, status, path + ' ' + JSON.stringify(result));
  return result;
}

async function clickRequest(page, name, path, status, method = 'POST') {
  const response = page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === method);
  const scope = page.getByRole('dialog');
  await (await scope.count() ? scope : page).getByRole('button', { name, exact: true }).click();
  const finished = await response;
  assert.equal(finished.status(), status, await finished.text());
  return finished.json();
}

async function publish(page, reason) {
  await page.getByRole('button', { name: '发布配置', exact: true }).click();
  await page.getByLabel('发布原因').fill(reason);
  return clickRequest(page, '发布配置', root + '/publish', 201);
}

async function addProvider(page, id, url) {
  await page.getByRole('button', { name: '添加供应商' }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByLabel('供应商 ID').fill(id);
  await drawer.getByLabel('显示名称').fill(id);
  await drawer.getByLabel('Base URL').fill(url);
  await drawer.getByLabel('API Key').fill(mockKey);
  await clickRequest(page, '继续选模', root + '/draft/discover', 200);
}

let ownerToken;
let baseline;
try {
  const [owner, operator, ordinary] = await Promise.all([
    tab({ width: 1280, height: 820 }), tab({ width: 390, height: 710 }), tab(),
  ]);
  await owner.goto(origins.user);
  await owner.getByLabel('数字验证码', { exact: true }).waitFor();
  const correct = captchaAnswer(await owner.content());
  await submitLogin(owner, 'owner', { captcha: correct === '0000' ? '1111' : '0000' });
  await owner.getByRole('alert').getByText('数字验证码有误，请重试。').waitFor();
  await submitLogin(owner, 'owner', { password: 'incorrect-local-password' });
  await owner.getByRole('alert').getByText('用户名或密码有误，请重试。').waitFor();
  await owner.getByRole('button', { name: '刷新数字验证码' }).click();
  await owner.getByLabel('数字验证码', { exact: true }).waitFor();
  await snapshot(owner, 'login');
  await submitLogin(owner, 'owner');
  await destination(owner, origins.admin, '/accounts');
  await owner.getByRole('heading', { name: '账号管理', exact: true }).waitFor();
  await owner.goto(origins.user);
  await destination(owner, origins.admin, '/accounts');

  await operator.goto(origins.admin + '/models?view=original');
  await submitLogin(operator, 'operator');
  await destination(operator, origins.admin, '/models');
  assert.equal(new URL(operator.url()).search, '?view=original');
  await operator.getByRole('heading', { name: '模型配置', exact: true }).waitFor();
  assert.equal(await operator.getByRole('button', { name: '添加供应商' }).count(), 0);
  await operator.getByRole('button', { name: '打开菜单' }).click();
  await operator.getByRole('navigation').getByRole('link', { name: '站内公告' }).click();
  await operator.getByRole('heading', { name: '站内公告', exact: true }).waitFor();
  await operator.goto(origins.admin + '/audit');
  await operator.getByText('此页面仅所有者可访问。').waitFor();
  await operator.evaluate(() => {
    const key = Object.keys(sessionStorage).find(item => item.startsWith('oidc.user:'));
    const session = JSON.parse(sessionStorage.getItem(key));
    session.expires_at = 1;
    sessionStorage.setItem(key, JSON.stringify(session));
  });
  await operator.reload();
  await operator.getByText('登录已过期，请重新登录。').waitFor();
  await operator.getByRole('button', { name: '打开统一登录' }).click();
  await destination(operator, origins.admin, '/accounts');
  await operator.getByRole('heading', { name: '账号管理' }).waitFor();

  await ordinary.goto(origins.admin + '/audit');
  await submitLogin(ordinary, 'user');
  await destination(ordinary, origins.user, '/');
  await ordinary.getByRole('button', { name: '新建对话' }).waitFor();
  await ordinary.getByRole('button', { name: '退出登录' }).click();
  await ordinary.waitForURL(url => url.origin === origins.user && url.searchParams.has('signedOut'));
  await ordinary.getByRole('button', { name: '通过身份服务登录' }).click();
  await ordinary.getByLabel('数字验证码', { exact: true }).waitFor();

  const [userToken, wrongAdminToken, operatorToken, adminRouteToken, freshOwnerToken] = await Promise.all([
    accessToken(target, 'user', 'user'), accessToken(target, 'admin', 'user'),
    accessToken(target, 'admin', 'operator'), accessToken(target, 'user', 'owner'), accessToken(target, 'admin', 'owner'),
  ]);
  ownerToken = freshOwnerToken;
  assert.equal((await request(wrongAdminToken, '/v1/admin/me', 403)).error.code, 'FORBIDDEN');
  assert.equal((await request(userToken, '/v1/admin/me', 401)).error.code, 'UNAUTHENTICATED');
  assert.deepEqual(await request(adminRouteToken, '/v1/session/destination?adminPath=%2F%2Fexample.test', 200),
    { site: 'admin', path: '/accounts' });
  baseline = await request(ownerToken, root, 200);
  const publicModels = () => request(userToken, '/v1/models', 200).then(({ models }) => models.map(({ id }) => id).sort());
  const initialModels = await publicModels();
  const discovery = { revision: baseline.draft.revision, providerId: provider, baseUrl, apiKey: mockKey };
  assert.equal((await request(operatorToken, root + '/draft/discover', 403, discovery)).error.code, 'FORBIDDEN');
  const failures = [
    [{ apiKey: 'incorrect-mock-key' }, 422, 'MODEL_CREDENTIAL_REJECTED'],
    [{ baseUrl: origins.mock + '/empty/v1' }, 422, 'MODEL_DIRECTORY_EMPTY'],
    [{ baseUrl: origins.mock + '/absent/v1' }, 422, 'MODEL_DIRECTORY_UNSUPPORTED'],
    [{ baseUrl: origins.mock + '/slow/v1' }, 504, 'UPSTREAM_TIMEOUT'],
  ];
  const errorChecks = Promise.all(failures.map(async ([input, status, code]) => {
    const result = await request(ownerToken, root + '/draft/discover', status, { ...discovery, ...input });
    assert.equal(result.error.code, code);
  }));

  await owner.getByRole('link', { name: '模型配置' }).click();
  await addProvider(owner, provider, baseUrl);
  const table = owner.getByRole('region', { name: '模型目录' });
  assert.equal(await table.locator('tbody tr').count(), 3);
  await owner.getByRole('searchbox', { name: '搜索模型 ID' }).fill('mock-chat-v');
  await owner.getByLabel('选择筛选结果').check();
  await owner.getByRole('searchbox').clear();
  await owner.getByText('已选 2 项').waitFor();
  for (let i = 0; i < 2; i++) {
    await clickRequest(owner, '刷新目录', root + '/draft/discover', 200);
    assert.equal(await table.locator('tbody input:checked').count(), 2);
  }
  await snapshot(owner, 'desktop-models');
  const saved = await clickRequest(owner, '保存草稿', root + '/draft', 200, 'PUT');
  const savedProvider = saved.providers.find(p => p.id === provider);
  assert.equal(savedProvider.hasApiKey, true);
  assert.equal(Object.hasOwn(savedProvider, 'credentialRef'), false);
  assert.equal(JSON.stringify(saved).includes(mockKey), false);
  assert.deepEqual(await publicModels(), initialModels);
  const storedCredential = { revision: saved.revision, providerId: provider, baseUrl };
  assert.deepEqual((await request(ownerToken, root + '/draft/discover', 200, storedCredential)).models,
    ['mock-chat-v1', 'mock-chat-v2', 'mock-family/chat-v3']);
  assert.equal((await request(ownerToken, root + '/draft/discover', 409, discovery)).error.code, 'REVISION_CONFLICT');
  await errorChecks;

  const first = await publish(owner, 'Browser verification: publish two models');
  const selected = ['mock-chat-v1', 'mock-chat-v2'].map(model => provider + '/' + model);
  assert.deepEqual(await publicModels(), [...initialModels, ...selected].sort());
  await owner.getByRole('button', { name: '草稿', exact: true }).click();
  await owner.getByLabel('选择 mock-chat-v2', { exact: true }).uncheck();
  await table.getByText('待移除', { exact: true }).waitFor();
  await clickRequest(owner, '保存草稿', root + '/draft', 200, 'PUT');
  await publish(owner, 'Browser verification: remove one model');
  assert.deepEqual(await publicModels(), [...initialModels, selected[0]].sort());
  await owner.getByRole('button', { name: '发布历史' }).click();
  await owner.getByRole('row').filter({ hasText: first.versionId.slice(0, 8) })
    .getByRole('button', { name: '回滚' }).click();
  await owner.getByLabel('回滚原因').fill('Browser verification: restore both models');
  await clickRequest(owner, '回滚版本', root + '/rollback', 201);
  assert.deepEqual(await publicModels(), [...initialModels, ...selected].sort());
  assert.ok(first.versionId);

  await owner.getByRole('button', { name: '草稿', exact: true }).click();
  await addProvider(owner, provider + '-desktop', origins.mock + '/long/v1');
  const desktopList = owner.getByRole('region', { name: '模型目录' });
  assert.equal(await desktopList.locator('tbody tr').count(), 80);
  await owner.locator('.content').evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.equal(await desktopList.evaluate(el => {
    el.scrollTop = 900;
    const header = el.querySelector('th').getBoundingClientRect();
    return el.scrollTop > 0 && Math.abs(header.top - el.getBoundingClientRect().top) < 3;
  }), true);

  const mobile = await tab({ width: 390, height: 710 });
  await mobile.goto(origins.admin + '/models');
  await submitLogin(mobile, 'owner');
  await destination(mobile, origins.admin, '/models');
  await addProvider(mobile, provider + '-long', origins.mock + '/long/v1');
  const long = mobile.getByRole('region', { name: '模型目录' });
  assert.equal(await long.locator('tbody tr').count(), 80);
  await mobile.getByRole('searchbox').fill('mock-catalog-42');
  await long.getByLabel('选择 mock-catalog-42').check();
  await mobile.getByRole('searchbox').clear();
  await mobile.locator('.content').evaluate(el => { el.scrollTop = el.scrollHeight; });
  assert.equal(await long.evaluate(el => {
    el.scrollTop = 900;
    el.scrollLeft = 100;
    const header = el.querySelector('th').getBoundingClientRect();
    return el.scrollLeft > 0 && el.scrollTop > 0 && Math.abs(header.top - el.getBoundingClientRect().top) < 3;
  }), true);
  assert.ok((await mobile.locator('.draft-toolbar').boundingBox()).y < 710);
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390);
  await snapshot(mobile, 'mobile-models');
  await mobile.getByRole('button', { name: '手动添加' }).click();
  const drawer = mobile.getByRole('dialog');
  await drawer.getByRole('heading', { name: '添加模型' }).waitFor();
  assert.ok((await drawer.getByRole('button', { name: '应用到草稿' }).boundingBox()).y < 710);
  await snapshot(mobile, 'mobile-drawer');
  await mobile.setViewportSize({ width: 390, height: 400 });
  const drawerScroll = drawer.locator('.panel-body');
  assert.equal(await drawerScroll.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop > 0;
  }), true);
  assert.ok((await drawer.getByRole('heading').boundingBox()).y < 54);
  assert.ok((await drawer.getByRole('button', { name: '应用到草稿' }).boundingBox()).y < 400);
  console.log('Console passed: OIDC/CAPTCHA, three roles, target restoration, logout, paging, refresh, selection, publish, removal, rollback, failures and mobile scrolling.');
} finally {
  try {
    if (baseline && ownerToken) {
      const active = await request(ownerToken, root, 200);
      if (active.activeVersionId !== baseline.activeVersionId) await request(ownerToken, root + '/rollback', 201,
        { targetVersionId: baseline.activeVersionId, expectedActiveVersionId: active.activeVersionId, reason: 'Restore verification baseline' });
      if (active.draft.revision !== baseline.draft.revision) await request(ownerToken, root + '/draft', 200,
        { revision: active.draft.revision, providers: baseline.draft.providers.map(({ hasApiKey, ...p }) => p) }, 'PUT');
    }
  } finally {
    await browser.close();
  }
}
