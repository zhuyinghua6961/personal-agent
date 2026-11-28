import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { submitLogin } from '../../deploy/local/login-form.mjs';
import { accessToken } from './oidc.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('go-test');
const { origins } = target;
const root = '/v1/admin/model-config';
const suffix = randomUUID().slice(0, 8);
const providers = ['a', 'paired-b'].map((side) => ({
  id: `multi-${side}-${suffix}`, side, baseUrl: `${origins.mock}/${side}/v1`,
  key: 'local-mock-key' + (side === 'paired-b' ? '-b' : ''),
}));
const model = 'mock-chat-v1';
const owner = await accessToken(target, 'admin', 'owner');
const user = await accessToken(target, 'user', 'user');
async function api(path, token, method = 'GET', body) {
  const res = await fetch(origins.backend + path, { method, headers: { Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  assert.ok(res.ok, `${path}: ${res.status} ${!res.ok ? await res.text() : ''}`);
  return res.json();
}
const baseline = await api(root, owner);
const clean = ({ hasApiKey, ...provider }) => provider;
const publicIds = async () => (await api('/v1/models', user)).models.map(({ id }) => id);
async function route(provider) {
  const response = await fetch(origins.user + '/v1/chat/stream', { method: 'POST',
    headers: { Authorization: 'Bearer ' + user, 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelId: provider.id + '/' + model, messages: [{ role: 'user', content: 'Route check' }] }),
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  try {
    let text = '';
    while (!text.includes(`Mock ${provider.side.toUpperCase()} / ${model}`)) {
      const next = await reader.read();
      if (next.done) assert.fail('Expected completion from provider ' + provider.side);
      text += new TextDecoder().decode(next.value);
    }
  } finally {
    await reader.cancel();
  }
}
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
try {
  const page = await browser.newPage();
  await page.goto(origins.admin + '/models');
  await submitLogin(page, 'owner');
  const select = page.locator('#provider-selection');
  async function publish() {
    await page.getByRole('button', { name: '保存草稿' }).click();
    await page.getByText('草稿已保存。').waitFor();
    await page.getByRole('button', { name: '发布配置', exact: true }).click();
    await page.getByLabel('发布原因').fill('Verify independent suppliers');
    await page.getByRole('dialog').getByRole('button', { name: '发布配置', exact: true }).click();
    await page.getByText('模型配置已发布。').waitFor();
  }
  for (const provider of providers) {
    await page.getByRole('button', { name: '添加供应商' }).click();
    const drawer = page.getByRole('dialog');
    await drawer.getByLabel('供应商 ID').fill(provider.id);
    await drawer.getByLabel('显示名称').fill(provider.id);
    await drawer.getByLabel('Base URL').fill(provider.baseUrl);
    await drawer.getByLabel('API Key').fill(provider.key);
    await drawer.getByRole('button', { name: '继续选模' }).click();
    await page.getByLabel(`选择 ${model}`, { exact: true }).check();
  }
  await select.selectOption(providers[0].id);
  const refreshed = page.waitForResponse(response => response.url().endsWith('/draft/discover'));
  await page.getByRole('button', { name: '刷新目录' }).click();
  assert.equal((await refreshed).status(), 200);
  assert.ok(await page.getByLabel(`选择 ${model}`, { exact: true }).isChecked());
  await select.selectOption(providers[1].id);
  assert.ok(await page.getByLabel(`选择 ${model}`, { exact: true }).isChecked());
  await publish();
  await page.reload();
  for (const { id } of providers) await select.locator(`option[value="${id}"]`).waitFor({ state: 'attached' });
  const ids = await publicIds();
  for (const { id } of providers) assert.ok(ids.includes(`${id}/${model}`));
  await Promise.all(providers.map(route));
  const published = await api(root, owner);
  const { readToken } = JSON.parse(await readFile(join(target.state, 'service-tokens.json'), 'utf8'));
  const version = await api('/internal/v1/model-config/versions/' + published.activeVersionId, readToken);
  const broken = version.providers.find(({ id }) => id === providers[0].id).credentialRef;
  assert.match(broken, /^dev:[0-9a-f-]{36}$/);
  const credential = join(target.state, 'secrets', broken.slice(4));
  await rename(credential, credential + '.unavailable');
  try {
    assert.ok((await publicIds()).includes(providers[1].id + '/' + model));
    await route(providers[1]);
  } finally {
    await rename(credential + '.unavailable', credential);
  }
  const remaining = published.draft.providers.filter(({ id }) => id !== providers[0].id);
  const removed = await api(root + '/draft', owner, 'PUT', {
    revision: published.draft.revision, providers: remaining.map(clean),
  });
  const restored = await api(root + '/draft', owner, 'PUT', {
    revision: removed.revision, providers: published.draft.providers.map(clean),
  });
  assert.equal(restored.providers.find(({ id }) => id === providers[0].id).hasApiKey, true,
    'Restoring a published provider must recover its stored credential');
  await page.reload();
  await select.selectOption(providers[0].id);
  await page.getByRole('button', { name: '停用供应商' }).click();
  await publish();
  const first = providers[0].id + '/' + model;
  const second = providers[1].id + '/' + model;
  assert.ok(!(await publicIds()).includes(first) && (await publicIds()).includes(second));
  await page.getByRole('button', { name: '草稿', exact: true }).click();
  await select.selectOption(providers[0].id);
  await page.getByRole('button', { name: '移除', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '移除供应商', exact: true }).click();
  await publish();
  assert.ok(!(await publicIds()).includes(first) && (await publicIds()).includes(second));
  await route(providers[1]);
  const current = await api(root, owner);
  await api(root + '/rollback', owner, 'POST', {
    expectedActiveVersionId: current.activeVersionId, targetVersionId: published.activeVersionId, reason: 'Restore both providers',
  });
  assert.ok((await publicIds()).includes(first) && (await publicIds()).includes(second));
  await Promise.all(providers.map(route));
  console.log('Two suppliers passed independent discovery, draft, publish, reload, modelId routing, disable, remove and rollback.');
} finally {
  await browser.close();
  const current = await api(root, owner);
  if (current.activeVersionId !== baseline.activeVersionId) await api(root + '/rollback', owner, 'POST', {
    expectedActiveVersionId: current.activeVersionId, targetVersionId: baseline.activeVersionId, reason: 'Restore before multi-provider verification',
  });
  const latest = await api(root, owner);
  await api(root + '/draft', owner, 'PUT', { revision: latest.draft.revision,
    providers: baseline.draft.providers.map(({ hasApiKey, ...provider }) => provider) });
}
