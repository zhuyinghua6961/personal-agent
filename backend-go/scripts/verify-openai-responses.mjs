import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login, setBuiltinFixtureKey } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user, mock } = target.origins;
const root = '/v1/admin/model-config';
const key = 'local-mock-key-responses';
const suffix = randomUUID().slice(0, 8);
const listed = 'responses-' + suffix;
const manual = 'manual-' + suffix;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const owner = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 850 } });
const writer = await browser.newContext({ ignoreHTTPSErrors: true });
const admin = await owner.newPage();
const chat = await writer.newPage();
const dialog = admin.getByRole('dialog');
const group = (label) => admin.getByRole('region', { name: label, exact: true });
const json = async (context, path, options) => (await api(context, user, path, options)).json();
const state = () => json(owner, root);
const publicIds = async () => (await json(writer, '/v1/models')).models.map(({ id }) => id).sort();
const responseFor = (path, method) => admin.waitForResponse(r =>
  new URL(r.url()).pathname === root + path && r.request().method() === method);
const row = (id) => admin.getByRole('listitem', { name: id, exact: true });
const addModels = (label) => group(label).getByRole('button', { name: '添加模型', exact: true });
const chatId = listed + '/responses-chat';
const manualId = manual + '/responses-manual';

async function addProvider(id, path, expectedStatus) {
  await admin.getByRole('button', { name: '添加供应商' }).click();
  await dialog.getByLabel('供应商 ID').fill(id);
  await dialog.getByLabel('显示名称').fill(id);
  await dialog.getByLabel('协议', { exact: true }).selectOption('openai-responses');
  await dialog.getByLabel('Base URL').fill(mock + path);
  await dialog.getByLabel('API Key').fill(key);
  const discovered = responseFor('/draft/discover', 'POST');
  await dialog.getByRole('button', { name: '保存并获取模型' }).click();
  const response = await discovered;
  assert.equal(response.status(), expectedStatus, await response.text());
}

async function save() {
  const saved = responseFor('/draft', 'PUT');
  await admin.getByRole('button', { name: '保存草稿', exact: true }).click();
  await admin.getByText('草稿已保存。', { exact: true }).waitFor();
  const response = await saved;
  assert.equal(response.status(), 200);
  return response.json();
}

async function probe(label, name, id) {
  const tested = responseFor('/draft/tests', 'POST');
  await group(label).getByRole('row').filter({ hasText: name }).getByRole('button', { name: '测试连接' }).click();
  await admin.getByText(id + ' 连接成功', { exact: false }).waitFor();
  const response = await tested;
  assert.equal(response.status(), 200);
  const result = await response.json();
  assert.equal(result.ok, true);
  assert.ok(result.latencyMs >= 0);
}

let baseline;
try {
  clearLoginLimits(target);
  await login(admin, target, 'owner', { entry: '/models', destination: '/models' });
  await login(chat, target, 'user');
  await setBuiltinFixtureKey(owner, user);
  baseline = await state();
  const initial = await publicIds();

  await addProvider(listed, '/vendor/responses/v1/', 200);
  await addModels('聊天模型').click();
  await dialog.getByRole('searchbox').fill('Responses 模拟');
  await dialog.getByRole('checkbox', { name: '选择 responses-chat · ' + listed, exact: true }).check();
  await dialog.getByRole('button', { name: '添加所选' }).click();

  await addProvider(manual, '/vendor/manual/v1', 422);
  await row(manual).getByRole('alert').getByText('手动', { exact: false }).waitFor();
  await addModels('OCR（旧版）').click();
  await dialog.getByRole('button', { name: '手动添加' }).click();
  const manualDialog = admin.getByRole('dialog', { name: '手动添加 · OCR（旧版）' });
  await manualDialog.getByLabel('供应商').selectOption(manual);
  await manualDialog.getByLabel('上游模型 ID').fill('responses-manual');
  await manualDialog.getByRole('button', { name: '添加到草稿' }).click();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();

  const firstDraft = await save();
  for (const id of [listed, manual]) {
    const configured = firstDraft.providers.find((entry) => entry.id === id);
    assert.equal(configured.protocol, 'openai-responses');
    assert.equal(configured.hasApiKey, true);
    assert.equal(Object.hasOwn(configured, 'credentialRef'), false);
  }
  assert.doesNotMatch(JSON.stringify(firstDraft), /local-mock-key-responses/);
  assert.deepEqual(await publicIds(), initial);

  await row(listed).getByRole('button', { name: '连接设置' }).click();
  assert.equal(await dialog.getByLabel('API Key').inputValue(), '');
  assert.equal(await dialog.getByLabel('协议', { exact: true }).inputValue(), 'openai-responses');
  await dialog.getByLabel('显示名称').fill('Responses 模拟供应商');
  await dialog.getByRole('button', { name: '应用到草稿' }).click();
  const edited = await save();
  assert.equal(edited.providers.find((entry) => entry.id === listed).hasApiKey, true);
  await probe('聊天模型', 'Responses 模拟聊天模型', chatId);
  await probe('OCR（旧版）', 'responses-manual', manualId);

  await admin.getByRole('button', { name: '发布配置', exact: true }).click();
  await dialog.getByLabel('发布原因').fill('Responses 端到端验证');
  const published = responseFor('/publish', 'POST');
  await dialog.getByRole('button', { name: '发布配置', exact: true }).click();
  assert.equal((await published).status(), 201);
  await admin.getByText('模型配置已发布。', { exact: true }).waitFor();
  const active = (await state()).activeConfig.providers;
  assert.equal(active.find((entry) => entry.id === listed).protocol, 'openai-responses');
  assert.ok(active.some((entry) => entry.protocol === 'openai-compatible'));
  assert.deepEqual(await publicIds(), [...initial, chatId].sort());

  await chat.getByRole('button', { name: '刷新模型目录' }).click();
  const models = chat.getByRole('combobox', { name: '模型' });
  await models.selectOption(chatId);
  const strength = chat.getByRole('combobox', { name: '推理强度' });
  assert.deepEqual(await strength.locator('option').evaluateAll(options => options.map(option => option.value)), ['', 'low', 'high']);
  await strength.selectOption('low');
  const input = chat.getByRole('textbox', { name: '消息' });
  const send = chat.getByRole('button', { name: '发送', exact: true });
  const replies = chat.getByRole('log');
  await input.fill('responses first turn');
  await send.click();
  await replies.getByText('Responses first answer', { exact: true }).waitFor();
  assert.equal(await chat.getByRole('button', { name: '本轮联网' }).count(), 0);
  await strength.selectOption('');
  await input.fill('responses second turn');
  await send.click();
  await replies.getByText('Responses remembered both earlier messages', { exact: true }).waitFor();
  const turnProcess = replies.locator('.turn-process').last().and(chat.locator('[data-state="completed"]'));
  await turnProcess.locator('summary').click();
  await turnProcess.locator('.turn-stage').filter({ hasText: '采用网页资料' }).getByRole('button', { name: '模拟联网来源' }).waitFor();

  const followUpsEnabled = process.env.CHAT_FOLLOW_UP_QUESTIONS_ENABLED === 'true';
  if (followUpsEnabled) {
    await replies.getByRole('group', { name: '推荐追问' }).getByRole('button').first().waitFor();
  }

  const response = await fetch(mock + '/responses-fixture-calls', { headers: { Authorization: 'Bearer local-mock-key' } });
  assert.equal(response.status, 200);
  const calls = await response.json();
  const second = calls.find(({ stream, input }) => stream && input.at(-1).content === 'responses second turn');
  assert.equal(second.path, '/vendor/responses/v1/responses');
  assert.equal(second.store, false);
  assert.equal(second.reasoning, undefined);
  assert.equal(second.tools, undefined);
  assert.ok(second.input.some(({ content }) => content.includes('DeepSeek fixture search evidence')));
  const first = calls.find(({ stream, input }) => stream && input.at(-1).content === 'responses first turn');
  assert.equal(first.tools, undefined);
  assert.deepEqual(first.reasoning, { effort: 'low' });
  assert.ok(second.instructions.trim());
  assert.ok(calls.some(({ path, stream }) => path === '/vendor/manual/v1/responses' && !stream));
  if (followUpsEnabled) {
    const followUp = calls.find(({ stream, instructions, input }) => !stream &&
      typeof instructions === 'string' && instructions.startsWith('Suggest three or four short follow-up messages') &&
      JSON.parse(input.at(-1).content).question === 'responses second turn');
    assert.ok(followUp);
    assert.equal(followUp.tools, undefined);
    assert.equal(followUp.store, false);
    assert.equal(JSON.parse(followUp.input.at(-1).content).answer, 'Responses remembered both earlier messages');
    console.log('PASS non-streaming Responses follow-up questions without tools.');
  }
  console.log('PASS Chromium Responses discovery, manual entry, stored key, model probes, publishing alongside Chat Completions, model selection, two-turn chat and Web Search citations.');
} finally {
  try {
    if (baseline) {
      let current = await state();
      if (current.activeVersionId !== baseline.activeVersionId) {
        await json(owner, root + '/rollback', { method: 'POST', status: 201,
          data: { expectedActiveVersionId: current.activeVersionId, targetVersionId: baseline.activeVersionId,
            reason: 'Restore baseline after Responses verification' } });
        current = await state();
      }
      if (current.draft.revision !== baseline.draft.revision) {
        await api(owner, user, root + '/draft', { method: 'PUT', data: { revision: current.draft.revision,
          providers: baseline.draft.providers.map(({ hasApiKey, ...provider }) => provider) } });
      }
    }
  } finally {
    await browser.close();
  }
}
