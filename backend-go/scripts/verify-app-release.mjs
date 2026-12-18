import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const origin = target.origins.user;
const path = '/v1/admin/app-release';
const apkUrl = 'https://downloads.example.test/personal-agent-140.apk';
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });

try {
  clearLoginLimits(target);
  const owner = await browser.newPage({ ignoreHTTPSErrors: true });
  const visitor = await browser.newPage({ ignoreHTTPSErrors: true });
  await api(visitor, origin, path, { status: 401 });
  await login(owner, target, 'owner', { entry: '/app-release', destination: '/app-release' });
  await owner.getByRole('heading', { name: 'App 发版' }).waitFor();
  await owner.setViewportSize({ width: 375, height: 812 });
  assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

  await owner.getByLabel('版本号', { exact: true }).fill('1.4.0');
  await owner.getByLabel(/构建号/).fill('140');
  await owner.getByLabel('APK 下载地址').fill(apkUrl);
  await owner.getByLabel('更新说明').fill('优化对话列表');
  await owner.getByRole('button', { name: '保存草稿' }).click();
  await owner.getByText('草稿已保存。').waitFor();
  await owner.reload();
  await owner.getByRole('heading', { name: '编辑 Android 版本草稿' }).waitFor();
  assert.equal(await owner.getByLabel('版本号', { exact: true }).inputValue(), '1.4.0');
  await api(visitor, origin, '/download', { status: 404 });
  assert.deepEqual(await (await api(visitor, origin, '/download?versionCode=130')).json(), { updateAvailable: false });

  const publish = owner.getByRole('button', { name: '发布版本', exact: true });
  await publish.press('Enter');
  const dialog = owner.getByRole('dialog', { name: '发布 Android 1.4.0？' });
  const cancel = dialog.getByRole('button', { name: '取消' });
  await cancel.waitFor();
  assert.equal(await cancel.evaluate((el) => document.activeElement === el), true);
  await cancel.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await publish.evaluate((el) => document.activeElement === el), true);

  const publishRoute = path + '/publish';
  await owner.route('**' + publishRoute, (route) => route.fulfill({
    status: 503,
    json: { error: { code: 'TEMPORARY_UNAVAILABLE', message: '暂时无法发布' } },
  }), { times: 1 });
  await publish.press('Enter');
  const confirm = dialog.getByRole('button', { name: '确认发布' });
  await confirm.click();
  await dialog.getByRole('alert').getByText('暂时无法发布').waitFor();
  await confirm.click();
  await owner.getByText('Android 1.4.0 已发布。').waitFor();
  assert.equal(await publish.evaluate((el) => document.activeElement === el), true);

  const release = await (await api(visitor, origin, '/download?versionCode=130')).json();
  assert.deepEqual(release, {
    updateAvailable: true,
    versionName: '1.4.0',
    versionCode: 140,
    notes: '优化对话列表',
    downloadUrl: '/download',
  });
  assert.deepEqual(await (await api(visitor, origin, '/download?versionCode=140')).json(), { updateAvailable: false });
  assert.equal((await api(visitor, origin, '/download', { status: 302 })).headers().location, apkUrl);

  await visitor.goto(origin);
  const download = visitor.getByRole('link', { name: '下载 Android App', exact: true });
  assert.equal(await download.getAttribute('href'), '/download');
  const [redirect] = await Promise.all([
    visitor.waitForResponse((response) => response.url() === origin + '/download' && response.status() === 302),
    download.press('Enter'),
  ]);
  assert.equal(redirect.headers().location, apkUrl);

  const operator = await browser.newPage({ ignoreHTTPSErrors: true });
  await login(operator, target, 'operator', { entry: '/accounts', destination: '/accounts' });
  await api(operator, origin, path, { status: 403 });
  assert.equal(await operator.getByRole('link', { name: 'App 发版' }).count(), 0);
  console.log('PASS Android draft, publish retry, public download, optional update, focus, narrow view and owner-only access');
} finally {
  await browser.close();
}
