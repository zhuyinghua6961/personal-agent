import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user, mock } = target.origins;
const root = '/v1/admin/model-config';
const suffix = randomUUID().slice(0, 8);
const a = 'catalog-a-' + suffix;
const b = 'catalog-b-' + suffix;
const model = 'mock-chat-v1';
const labels = ['聊天模型', 'OCR（旧版）', 'Embedding', 'Rerank', '意图识别（Intent）', '语音识别（ASR）'];
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 820 } });
const writer = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await context.newPage();
const userPage = await writer.newPage();
const dialog = page.getByRole('dialog');
const row = (id) => page.getByRole('listitem', { name: id, exact: true });
const group = (name) => page.getByRole('region', { name, exact: true });
const picker = (label) => group(label).getByRole('button', { name: '添加模型', exact: true });
const option = (id, modelId = model) => dialog.getByRole('checkbox', { name: '选择 ' + modelId + ' · ' + id, exact: true });
const json = async (ctx, path, options) => (await api(ctx, user, path, options)).json();
const state = () => json(context, root);
const publicIds = async () => (await json(writer, '/v1/models')).models.map(({ id }) => id).sort();
const responseFor = (path, method) => page.waitForResponse(r => new URL(r.url()).pathname === root + path && r.request().method() === method);

async function addProvider(id, path, key) {
  const button = page.getByRole('button', { name: '添加供应商' });
  await button.click();
  await dialog.getByLabel('供应商 ID').fill(id);
  await dialog.getByLabel('显示名称').fill(id);
  assert.equal(await dialog.getByLabel('协议', { exact: true }).inputValue(), 'openai-compatible');
  await dialog.getByLabel('Base URL').fill(mock + path + '/v1');
  await dialog.getByLabel('API Key').fill(key);
  const response = responseFor('/draft/discover', 'POST');
  await dialog.getByRole('button', { name: '保存并获取模型' }).click();
  assert.equal((await response).status(), 200);
  assert.equal(await button.evaluate(el => el === document.activeElement), true);
}

async function refresh(id, status = 200) {
  const response = responseFor('/draft/discover', 'POST');
  await row(id).getByRole('button', { name: /刷新目录|重试获取目录/ }).click();
  const completed = await response;
  assert.equal(completed.status(), status, await completed.text());
  return completed.json();
}

async function mode(value) {
  const response = await fetch(mock + '/catalog-fixture-mode', { method: 'PUT',
    headers: { Authorization: 'Bearer local-mock-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: value }) });
  assert.equal(response.status, 204);
}

async function save() {
  const response = responseFor('/draft', 'PUT');
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await page.getByText('草稿已保存。', { exact: true }).waitFor();
  const completed = await response;
  assert.equal(completed.status(), 200);
  return completed.json();
}

async function publish(reason) {
  await page.getByRole('button', { name: '发布配置', exact: true }).click();
  await dialog.getByLabel('发布原因').fill(reason);
  const response = responseFor('/publish', 'POST');
  await dialog.getByRole('button', { name: '发布配置', exact: true }).click();
  await page.getByText('模型配置已发布。', { exact: true }).waitFor();
  assert.equal((await response).status(), 201);
  return (await response).json();
}

async function runtimeChat(id, side) {
  const turn = await json(writer, '/v1/conversations', { method: 'POST', status: 202,
    headers: { 'Idempotency-Key': randomUUID() }, data: { modelId: id + '/' + model, content: 'Verify supplier routing' } });
  for (let attempt = 0; attempt < 160; attempt++) {
    const { messages } = await json(writer, '/v1/conversations/' + turn.id);
    const answer = messages.find(({ id }) => id === turn.assistantMessageId);
    assert.notEqual(answer?.status, 'failed', JSON.stringify(answer?.error));
    if (answer?.status === 'completed') {
      assert.match(answer.content, new RegExp('Mock ' + side + ' / ' + model));
      return;
    }
    await delay(150);
  }
  assert.fail('Chat did not finish for ' + id);
}

let baseline;
try {
  clearLoginLimits(target);
  await login(page, target, 'owner', { entry: '/models', destination: '/models' });
  await login(userPage, target, 'user');
  baseline = await state();
  const initial = await publicIds();
  const initialActive = page.getByRole('button', { name: '当前配置', exact: true });
  await initialActive.click();
  for (const label of labels) await group(label).getByRole('heading', { name: label, exact: true }).waitFor();
  await page.getByRole('button', { name: '草稿', exact: true }).click();

  await addProvider(a, '/a', 'local-mock-key');
  await addProvider(b, '/paired-b', 'local-mock-key-b');
  await picker('聊天模型').click();
  const search = dialog.getByRole('searchbox');
  const filter = dialog.getByRole('combobox', { name: '按供应商过滤' });
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
  await search.fill('共享聊天模型');
  await filter.selectOption(a);
  assert.equal(await dialog.getByRole('checkbox').count(), 1);
  await option(a).focus();
  await page.keyboard.press('Space');
  await search.fill('MOCK-CHAT-V1');
  await filter.selectOption(b);
  await option(b).check();
  await dialog.getByText('已选 2 项', { exact: true }).waitFor();
  await filter.selectOption(a);
  assert.ok(await option(a).isChecked());
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await picker('聊天模型').evaluate(el => el === document.activeElement), true);
  assert.equal(await group('聊天模型').getByText('共享聊天模型', { exact: true }).count(), 0);

  await picker('聊天模型').click();
  await search.fill('共享聊天模型');
  await option(a).check();
  await option(b).check();
  await dialog.getByRole('button', { name: '添加所选' }).click();
  assert.equal(await group('聊天模型').getByText('共享聊天模型', { exact: true }).count(), 2);
  await picker('聊天模型').click();
  await search.fill(model);
  await filter.selectOption(a);
  await dialog.getByText('已添加', { exact: true }).waitFor();
  assert.ok(await option(a).isDisabled());
  assert.ok(await dialog.getByRole('button', { name: '添加所选' }).isDisabled());
  await dialog.getByRole('button', { name: '取消', exact: true }).click();

  for (const label of labels.slice(1)) {
    await picker(label).click();
    await search.fill(model);
    await filter.selectOption(a);
    await option(a).check();
    await dialog.getByRole('button', { name: '添加所选' }).click();
    await group(label).getByText('共享聊天模型', { exact: true }).waitFor();
    if (['Embedding', 'Rerank', '语音识别（ASR）'].includes(label)) {
      await group(label).getByText('运行时未接入', { exact: true }).waitFor();
      assert.equal(await group(label).getByRole('button', { name: '测试连接' }).count(), 0);
    }
  }

  await picker('Embedding').click();
  await dialog.getByRole('button', { name: '手动添加' }).click();
  const manual = page.getByRole('dialog', { name: '手动添加 · Embedding' });
  await manual.getByLabel('供应商').selectOption(b);
  await manual.getByLabel('上游模型 ID').fill('extras/embed:v1');
  await manual.getByRole('button', { name: '添加到草稿' }).click();
  await search.fill(model);
  await filter.selectOption(a);
  assert.ok(await option(a).isDisabled());
  await dialog.getByRole('button', { name: '取消', exact: true }).click();

  await mode('unavailable');
  await refresh(a, 502);
  await row(a).getByRole('alert').getByText('供应商目录请求失败', { exact: false }).waitFor();
  await refresh(b);
  await picker('聊天模型').click();
  await search.fill(model);
  assert.ok(await option(b).isDisabled());
  assert.ok(await option(a).isDisabled(), 'previously fetched catalog survives failure');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await mode('trimmed');
  await refresh(a);
  await picker('聊天模型').click();
  await filter.selectOption(a);
  await search.fill(model);
  await dialog.getByText('没有匹配的模型').waitFor();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await group('聊天模型').getByRole('button', { name: '编辑 ' + a + '/' + model }).click();
  await dialog.getByLabel('显示名称').fill('更新后的模型名');
  await dialog.getByRole('button', { name: '应用到草稿' }).click();
  await row(a).getByRole('button', { name: '连接设置' }).click();
  assert.equal(await dialog.getByLabel('API Key').inputValue(), '');
  await dialog.getByLabel('显示名称').fill('供应商 A');
  await dialog.getByRole('button', { name: '应用到草稿' }).click();
  await mode('full');
  assert.ok((await refresh(a)).models.includes(model));

  const saved = await save();
  const savedProvider = saved.providers.find(({ id }) => id === a);
  assert.equal(savedProvider.hasApiKey, true);
  assert.equal(Object.hasOwn(savedProvider, 'credentialRef'), false);
  assert.ok(!JSON.stringify(saved).includes('local-mock-key'));
  const savedModel = savedProvider.models.find(({ id }) => id === model);
  for (const key of ['chatEnabled', 'embedding', 'rerank', 'asr']) assert.equal(savedModel[key], true);
  for (const key of ['ocrPriority', 'intentPriority']) assert.ok(savedModel[key] > 0);
  assert.deepEqual(await publicIds(), initial);
  await group('聊天模型').getByRole('row').filter({ hasText: '更新后的模型名' }).getByRole('button', { name: '测试连接' }).click();
  await page.getByText(a + '/' + model + ' 连接成功', { exact: false }).waitFor();
  const first = await publish('Catalog verification published all six purposes');
  const ids = [...initial, a + '/' + model, b + '/' + model].sort();
  assert.deepEqual(await publicIds(), ids);
  await userPage.getByRole('button', { name: '刷新模型目录' }).click();
  const options = userPage.getByRole('combobox', { name: '模型' }).locator('option');
  await options.filter({ hasText: '更新后的模型名' }).waitFor({ state: 'attached' });
  assert.deepEqual((await options.evaluateAll(items => items.map(item => item.value))).sort(), ids);
  await Promise.all([runtimeChat(a, 'A'), runtimeChat(b, 'PAIRED-B')]);

  await page.getByRole('button', { name: '草稿', exact: true }).click();
  await group('聊天模型').getByRole('button', { name: '从聊天模型移除 ' + a + '/' + model }).click();
  await group('OCR（旧版）').getByText('更新后的模型名', { exact: true }).waitFor();
  await group('意图识别（Intent）').getByText('更新后的模型名', { exact: true }).waitFor();
  const secondDraft = (await save()).providers.find(({ id }) => id === a);
  assert.deepEqual(secondDraft.models.find(({ id }) => id === model), { ...savedModel, chatEnabled: false });
  await publish('Catalog verification removed chat membership');
  assert.deepEqual(await publicIds(), ids.filter(id => id !== a + '/' + model));
  await page.getByRole('button', { name: '发布历史' }).click();
  await page.getByRole('row').filter({ hasText: first.versionId.slice(0, 8) }).getByRole('button', { name: '回滚' }).click();
  await dialog.getByLabel('回滚原因').fill('Catalog verification restored chat membership');
  const rollback = responseFor('/rollback', 'POST');
  await dialog.getByRole('button', { name: '回滚版本' }).click();
  assert.equal((await rollback).status(), 201);
  await page.getByText('已回滚并发布新版本。').waitFor();
  assert.deepEqual(await publicIds(), ids);
  assert.deepEqual((await state()).activeConfig.providers.find(({ id }) => id === a).models, savedProvider.models);

  await page.getByRole('button', { name: '草稿', exact: true }).click();
  await addProvider('long-' + suffix, '/long', 'local-mock-key');
  await page.setViewportSize({ width: 390, height: 400 });
  await picker('聊天模型').click();
  await filter.selectOption('long-' + suffix);
  await dialog.getByRole('button', { name: '下一页' }).click();
  await option('long-' + suffix, 'mock-catalog-120').check();
  assert.equal(await dialog.locator('.panel-body').evaluate(el => el.scrollTop > 0), true);
  assert.ok((await dialog.getByRole('button', { name: '添加所选' }).boundingBox()).y < 400);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  console.log('Passed two mock catalogs, name/ID search, filtering, cross-provider selection, cancellation, deduplication, keyboard focus, mobile scrolling, manual entry, refresh isolation, draft, publish, chat routing, per-purpose removal and rollback.');
} finally {
  try {
    await mode('full');
    if (baseline) {
      let current = await state();
      if (current.activeVersionId !== baseline.activeVersionId) {
        await json(context, root + '/rollback', { method: 'POST', status: 201,
          data: { expectedActiveVersionId: current.activeVersionId, targetVersionId: baseline.activeVersionId,
            reason: 'Restore baseline after catalog verification' } });
        current = await state();
      }
      if (current.draft.revision !== baseline.draft.revision) {
        await api(context, user, root + '/draft', { method: 'PUT', data: { revision: current.draft.revision,
          providers: baseline.draft.providers.map(({ hasApiKey, ...provider }) => provider) } });
      }
    }
  } finally {
    await browser.close();
  }
}
