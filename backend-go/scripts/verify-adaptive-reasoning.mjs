import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, pgBin } from './local-config.mjs';

const target = localConfig('auth-test');
const { user, mock } = target.origins;
const root = '/v1/admin/model-config';
const providerId = 'adaptive-' + randomUUID().slice(0, 8);
const id = (model) => providerId + '/' + model;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const owner = await browser.newContext({ ignoreHTTPSErrors: true });
const writer = await browser.newContext({ ignoreHTTPSErrors: true });
const admin = await owner.newPage();
const chat = await writer.newPage();
const dialog = admin.getByRole('dialog');
const json = async (context, path, options) => (await api(context, user, path, options)).json();
const state = () => json(owner, root);
const opts = (select) => select.locator('option').evaluateAll(options => options.map(option => option.value));
const responseFor = (path, method) => admin.waitForResponse(r =>
  new URL(r.url()).pathname === root + path && r.request().method() === method);
const clean = (providers) => providers.map(({ hasApiKey, ...provider }) => provider);
const addModels = () => admin.getByRole('region', { name: '聊天模型', exact: true })
  .getByRole('button', { name: '添加模型', exact: true }).click();
const testModel = (revision, modelId, thinkingEffort, status = 200) =>
  json(owner, root + '/draft/tests', { method: 'POST', status, data: { revision, modelId, thinkingEffort } });
const log = async () => (await fetch(mock + '/adaptive-calls', {
  headers: { Authorization: 'Bearer local-mock-key' },
})).json();
const psql = (statement) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-Atc', statement], { encoding: 'utf8' });

async function manualModel(upstreamId) {
  await dialog.getByRole('button', { name: '手动添加' }).click();
  const manual = admin.getByRole('dialog', { name: '手动添加 · 聊天模型' });
  await manual.getByLabel('供应商').selectOption(providerId);
  await manual.getByLabel('上游模型 ID').fill(upstreamId);
  await manual.getByRole('button', { name: '添加到草稿' }).click();
}

let baseline;
try {
  clearLoginLimits(target);
  await login(admin, target, 'owner', { entry: '/models', destination: '/models' });
  await login(chat, target, 'user');
  baseline = await state();

  await admin.getByRole('button', { name: '添加供应商' }).click();
  await dialog.getByLabel('供应商 ID').fill(providerId);
  await dialog.getByLabel('显示名称').fill(providerId);
  await dialog.getByLabel('协议', { exact: true }).selectOption('openai-compatible');
  await dialog.getByLabel('Base URL').fill(mock + '/adaptive/v1');
  await dialog.getByLabel('API Key').fill('local-mock-key');
  const discovered = responseFor('/draft/discover', 'POST');
  await dialog.getByRole('button', { name: '保存并获取模型' }).click();
  assert.equal((await discovered).status(), 200);

  await addModels();
  await dialog.getByRole('checkbox', { name: '选择 mock-chat-v1 · ' + providerId, exact: true }).check();
  await dialog.getByRole('button', { name: '添加所选' }).click();
  await addModels();
  await manualModel('mock-chat-v2');
  await manualModel('mock-family/chat-v3');
  await manualModel('mock-manual');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await admin.getByRole('button', { name: '编辑 ' + id('mock-manual'), exact: true }).click();
  await dialog.getByLabel('上下文窗口（token）').fill('1000000');
  assert.equal(await dialog.getByLabel('预留输出（token）').getAttribute('placeholder'), '自动，上限 100,000');
  await dialog.getByRole('group', { name: '手动设置推理强度' }).getByRole('checkbox', { name: 'high', exact: true }).check();
  await dialog.getByRole('button', { name: '应用到草稿' }).click();
  const saved = responseFor('/draft', 'PUT');
  await admin.getByRole('button', { name: '保存草稿', exact: true }).click();
  const draftResponse = await saved;
  assert.equal(draftResponse.status(), 200, await draftResponse.text());
  const draft = await draftResponse.json();
  const addedModels = draft.providers.find(p => p.id === providerId).models;
  assert.deepEqual(addedModels.map(model => model.reasoning.efforts), [['low', 'medium'], ['medium', 'high'], [], []]);
  assert.ok(addedModels.every(model => model.defaultOutputReserve === 100_000));
  assert.deepEqual(addedModels[3].reasoningEfforts, ['high']);

  await admin.getByRole('button', { name: '编辑 ' + id('mock-chat-v2'), exact: true }).click();
  const readOnly = dialog.getByLabel('自动识别的推理强度', { exact: true });
  assert.equal(await readOnly.inputValue(), 'medium、high');
  assert.equal(await readOnly.getAttribute('readonly'), '');
  assert.equal(await dialog.getByText('供应商参数协议', { exact: true }).count(), 0);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();

  assert.equal((await testModel(draft.revision, id('mock-chat-v2'), 'high')).ok, true);
  assert.equal((await testModel(draft.revision, id('mock-manual'), 'high')).ok, true);
  assert.equal((await testModel(draft.revision, id('mock-manual'), 'low', 422)).error.code, 'THINKING_UNAVAILABLE');
  assert.equal((await testModel(draft.revision, id('mock-chat-v2'), 'low', 422)).error.code, 'THINKING_UNAVAILABLE');

  await admin.getByRole('button', { name: '发布配置', exact: true }).click();
  await dialog.getByLabel('发布原因').fill('推理强度端到端验收');
  const published = responseFor('/publish', 'POST');
  await dialog.getByRole('button', { name: '发布配置', exact: true }).click();
  assert.equal((await published).status(), 201);
  const { activeVersionId } = await state();
  await chat.getByRole('button', { name: '刷新模型目录' }).click();

  const models = chat.getByRole('combobox', { name: '模型' });
  const strength = chat.getByRole('combobox', { name: '推理强度' });
  const input = chat.getByRole('textbox', { name: '消息' });
  const send = async (message) => {
    const replies = chat.getByRole('log').getByText(/Mock ADAPTIVE.*complete/);
    const count = await replies.count();
    await input.fill(message);
    await chat.getByRole('button', { name: '发送', exact: true }).click();
    await replies.nth(count).waitFor();
  };
  await models.selectOption(id('mock-chat-v1'));
  assert.deepEqual(await opts(strength), ['', 'low', 'medium']);
  await strength.selectOption('low');
  await models.selectOption(id('mock-chat-v2'));
  assert.deepEqual(await opts(strength), ['', 'medium', 'high']);
  assert.equal(await strength.inputValue(), '');
  await models.selectOption(id('mock-chat-v1'));
  assert.equal(await strength.inputValue(), '');
  await strength.selectOption('low');
  const message = 'adaptive selected ' + providerId;
  const created = chat.waitForResponse(response => new URL(response.url()).pathname === '/v1/conversations' &&
    response.request().method() === 'POST');
  await send(message);
  const { id: conversationId } = await (await created).json();

  await models.selectOption(id('mock-chat-v2'));
  assert.equal(await strength.inputValue(), '');
  await strength.selectOption('high');
  const secondModelMessage = 'adaptive second model ' + providerId;
  await send(secondModelMessage);

  await models.selectOption(id('mock-manual'));
  assert.deepEqual(await opts(strength), ['', 'high']);
  await strength.selectOption('high');
  const manualModelMessage = 'adaptive manual ' + providerId;
  await send(manualModelMessage);

  const unknown = addedModels[2].id;
  await models.selectOption(id(unknown));
  assert.equal(await strength.count(), 0);
  const defaultMessage = 'adaptive unknown ' + providerId;
  await send(defaultMessage);
  const invalid = await json(writer, '/v1/conversations', { method: 'POST', status: 422,
    headers: { 'Idempotency-Key': randomUUID() }, data: { modelId: id(unknown), content: 'unsupported', thinkingEffort: 'high' } });
  assert.equal(invalid.error.code, 'THINKING_UNAVAILABLE');

  const providerIndex = Number(psql(`SELECT n-1 FROM model_config_versions v,
    jsonb_array_elements(v.providers) WITH ORDINALITY AS p(config,n)
    WHERE v.id='${activeVersionId}' AND config->>'id'='${providerId}'`).trim());
  const legacy = { protocol: 'deepseek', modes: ['enabled'], efforts: ['high'], defaultMode: 'enabled', defaultEffort: 'high' };
  const legacyVersion = randomUUID();
  psql(`BEGIN;
    INSERT INTO model_config_versions (id, providers, published_by, reason)
    SELECT '${legacyVersion}', jsonb_set(providers #- '{${providerIndex},models,2,reasoning}',
      '{${providerIndex},models,2,thinking}', '${JSON.stringify(legacy)}'::jsonb), published_by, 'Legacy fixture'
    FROM model_config_versions WHERE id = '${activeVersionId}';
    UPDATE model_config_active SET version_id = '${legacyVersion}';
    COMMIT`);
  await chat.getByRole('button', { name: '刷新模型目录' }).click();
  assert.equal(await strength.count(), 0);
  await chat.getByRole('log').getByText(message, { exact: true }).waitFor();

  const legacyMessage = 'adaptive old configuration ' + providerId;
  const legacyTurn = randomUUID(), queryId = randomUUID(), answerId = randomUUID();
  // Recreate a queued turn saved before capability detection, pinned to its old configuration.
  psql(`BEGIN;
    INSERT INTO conversation_turns (id,conversation_id,idempotency_key,user_message_id,assistant_message_id,
      model_id,config_version_id,request_id,status,thinking_mode,thinking_effort)
    VALUES ('${legacyTurn}','${conversationId}','${legacyTurn}','${queryId}','${answerId}',
      '${id(unknown)}','${legacyVersion}','${legacyTurn}','queued','enabled','high');
    INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content) VALUES
      ('${queryId}','${conversationId}','${legacyTurn}','user','${legacyMessage}'),
      ('${answerId}','${conversationId}','${legacyTurn}','assistant','');
    COMMIT`);
  let historicalAnswer;
  for (let attempt = 0; attempt < 100; attempt++) {
    const { messages } = await json(writer, '/v1/conversations/' + conversationId);
    historicalAnswer = messages.find(({ id }) => id === answerId);
    if (['completed', 'failed'].includes(historicalAnswer?.status)) break;
    await delay(150);
  }
  assert.equal(historicalAnswer?.status, 'completed', JSON.stringify(historicalAnswer?.error));
  assert.equal(psql(`SELECT thinking_mode || ':' || thinking_effort FROM conversation_turns WHERE id='${legacyTurn}'`).trim(), 'enabled:high');

  const calls = await log();
  const request = (content) => calls.find(call => call.stream && call.content === content);
  assert.deepEqual(request(message), { model: 'mock-chat-v1', content: message, stream: true, effort: 'low' });
  assert.deepEqual(request(secondModelMessage), { model: 'mock-chat-v2', content: secondModelMessage, stream: true, effort: 'high' });
  assert.deepEqual(request(manualModelMessage), { model: 'mock-manual', content: manualModelMessage, stream: true, effort: 'high' });
  for (const content of [defaultMessage, legacyMessage]) {
    assert.deepEqual(request(content), { model: 'mock-family/chat-v3', content, stream: true });
  }
  assert.ok(calls.some(call => call.model === 'mock-chat-v2' && !call.stream && call.effort === 'high'));
  console.log('PASS Chromium protocol selection, catalog and manual entry, publication, per-model options, model switching, probe and chat bodies, and legacy published configuration.');
} finally {
  try {
    if (baseline) {
      const current = await state();
      const draft = await json(owner, root + '/draft', { method: 'PUT',
        data: { revision: current.draft.revision, providers: clean(baseline.draft.providers) } });
      if (current.activeVersionId !== baseline.activeVersionId) {
        await json(owner, root + '/rollback', { method: 'POST', status: 201,
          data: { targetVersionId: baseline.activeVersionId, expectedActiveVersionId: current.activeVersionId, reason: '恢复推理强度验收配置' } });
      }
      assert.ok(draft.revision > current.draft.revision);
    }
  } finally {
    await browser.close();
  }
}
