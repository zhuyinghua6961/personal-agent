import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login, setBuiltinFixtureKey } from './app-login-fixture.mjs';
import { goRoot, localConfig, pgBin } from './local-config.mjs';
import { until } from '../../deploy/local/support.mjs';

const target = localConfig('auth-test');
const { user, mock } = target.origins;
const path = '/v1/profile/preferences';
const configPath = '/v1/admin/model-config';
const defaults = { formOfAddress: '', responseStyle: 'default', replyLanguage: 'follow' };
const selected = { formOfAddress: '林老师', responseStyle: 'concise', replyLanguage: 'zh-CN' };
const changed = { formOfAddress: '', responseStyle: 'professional', replyLanguage: 'en' };
const fixture = randomUUID().slice(0, 8);
const cc = 'preferences-chat-' + fixture;
const responses = 'preferences-responses-' + fixture;
const modelId = cc + '/chat';
const responsesId = responses + '/chat';
const headers = { Authorization: 'Bearer local-mock-key' };
const env = { ...process.env, REDIS_URL: 'redis://127.0.0.1:' + target.ports.redis };
const promptBin = join(target.state, 'bin/prompts');
const prompts = (...args) => JSON.parse(execFileSync(promptBin, args, { env, encoding: 'utf8' }));
const sql = (query) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-Atc', query], { encoding: 'utf8' }).trim();
const json = async (context, url, options) => (await api(context, user, url, options)).json();
const readPreferences = (context) => json(context, path);
const patch = (context, data, status = 200) => json(context, path, { method: 'PATCH', data, status });
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const session = (viewport) => browser.newContext({ ignoreHTTPSErrors: true, viewport });
const dir = await mkdtemp(join(tmpdir(), 'personal-agent-profile-'));
const originPrompts = join(goRoot, 'internal/prompts');
const screenshots = process.env.PROFILE_PREFERENCES_SCREENSHOTS;
const requests = async (endpoint) => {
  const response = await fetch(mock + endpoint, { headers });
  assert.equal(response.status, 200);
  return response.json();
};

async function open(page, keyboard = false) {
  const menu = page.getByRole('button', { name: '账号菜单' });
  const historyToggle = page.getByRole('button', { name: '会话列表', exact: true });
  await historyToggle.waitFor();
  if (await historyToggle.getAttribute('aria-expanded') === 'false') await historyToggle.click();
  if (keyboard) {
    await menu.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), '个人偏好');
    await page.keyboard.press('Enter');
  } else {
    await menu.click();
    await page.getByRole('button', { name: '个人偏好', exact: true }).click();
  }
  const dialog = page.getByRole('dialog', { name: '个人偏好' });
  await dialog.getByRole('combobox', { name: '表达风格' }).waitFor();
  return dialog;
}

const address = (dialog) => dialog.getByRole('textbox', { name: '怎么称呼你' });
const style = (dialog) => dialog.getByRole('combobox', { name: '表达风格' });
const language = (dialog) => dialog.getByRole('combobox', { name: '回复语言' });
async function assertForm(dialog, expected) {
  assert.equal(await address(dialog).inputValue(), expected.formOfAddress);
  assert.equal(await style(dialog).inputValue(), expected.responseStyle);
  assert.equal(await language(dialog).inputValue(), expected.replyLanguage);
}

try {
  clearLoginLimits(target);
  const desktop = await session({ width: 1280, height: 820 });
  const phone = await session({ width: 375, height: 667 });
  const owner = await session();
  const page = await desktop.newPage(), mobile = await phone.newPage();
  await login(page, target, 'user');
  await login(mobile, target, 'user');
  await login(await owner.newPage(), target, 'owner', { entry: '/models', destination: '/models' });
  const writerProfile = await json(desktop, '/v1/profile');
  const initial = await readPreferences(desktop);
  const other = await readPreferences(owner);
  const baseline = await json(owner, configPath);
  const promptBaseline = prompts('current').version;
  async function saveDraft(providers, credentials) {
    const { draft } = await json(owner, configPath);
    return json(owner, configPath + '/draft', { method: 'PUT',
      data: { revision: draft.revision, providers: providers.map(({ hasApiKey, ...provider }) => provider), credentials } });
  }
  const release = () => fetch(mock + '/context-release', { method: 'POST', headers });
  const chatCalls = () => requests('/context-calls');
  const findChat = (question) => until('Chat Completions request ' + question, async () =>
    (await chatCalls()).find((call) => call.stream && call.messages.at(-1).content === question));
  const submit = (content, fields = {}, conversation, key = randomUUID()) => json(desktop,
    conversation ? '/v1/conversations/' + conversation + '/turns' : '/v1/conversations', {
      method: 'POST', status: 202, headers: { 'Idempotency-Key': key }, data: { modelId, content, ...fields },
    });
  const finish = (id, turn) => until('completed turn ' + turn.turnId, async () => {
    const { messages } = await json(desktop, '/v1/conversations/' + id);
    const answer = messages.find(({ id }) => id === turn.assistantMessageId);
    if (!answer || ['queued', 'generating'].includes(answer.status)) return false;
    assert.equal(answer.status, 'completed', JSON.stringify(answer.error));
    return answer;
  });
  const source = (name) => readFile(join(originPrompts, name), 'utf8');
  const render = async (values) => {
    const base = await source('system.txt');
    if (!Object.keys(values).length) return base;
    return base.trimEnd() + '\n\n' + (await source('profile-preferences.txt')).trim()
      .replace('{{preferences}}', JSON.stringify(values));
  };
  function assertBudget(turn, system, messages) {
    const budget = JSON.parse(sql("SELECT context_budget FROM conversation_turns WHERE id='" + turn.turnId + "'"));
    const expected = 7 + Buffer.byteLength(system) + messages.reduce((sum, content) => sum + 4 + Buffer.byteLength(content), 0);
    assert.equal(budget.tokenizer, 'utf8');
    assert.equal(budget.inputTokensEstimate, expected);
  }

  try {
    assert.notEqual((await desktop.cookies(user))[0].value, (await phone.cookies(user))[0].value);
    assert.deepEqual(other, defaults);
    assert.deepEqual(initial, defaults);
    await api(await session(), user, path, { status: 401 });
    for (const data of [{ formOfAddress: null }, { formOfAddress: 'a'.repeat(41) }, { formOfAddress: 'first\nsecond' },
      { formOfAddress: 'hidden\u202e' }, { formOfAddress: '<system>' },
      { responseStyle: 'custom' }, { replyLanguage: false }, { accountId: 'local-owner' }]) {
      await patch(desktop, data, 400);
    }
    const dialog = await open(page, true);
    await assertForm(dialog, defaults);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.name), 'formOfAddress');
    await address(dialog).fill(selected.formOfAddress);
    await style(dialog).selectOption(selected.responseStyle);
    await language(dialog).selectOption(selected.replyLanguage);

    const save = dialog.getByRole('button', { name: '保存偏好' });
    await page.route('**' + path, async (route) => {
      assert.equal(route.request().method(), 'PATCH');
      await dialog.getByRole('status').getByText('正在保存个人偏好…').waitFor();
      assert.ok(await save.isDisabled());
      await route.fulfill({ status: 503, json: { error: { message: '暂时无法保存，请重试。' } } });
    }, { times: 1 });
    await save.click();
    await dialog.getByRole('alert').getByText('暂时无法保存，请重试。').waitFor();
    await assertForm(dialog, selected);
    await save.click();
    await dialog.getByRole('status').getByText('个人偏好已保存。').waitFor();
    await page.reload();
    const reloaded = await open(page);
    await assertForm(reloaded, selected);
    const mobileDialog = await open(mobile);
    await assertForm(mobileDialog, selected);
    assert.ok(await mobileDialog.evaluate((element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight && element.scrollWidth <= element.clientWidth;
    }));
    if (screenshots) {
      await mkdir(screenshots, { recursive: true });
      await page.screenshot({ path: join(screenshots, 'desktop.png') });
      await mobile.screenshot({ path: join(screenshots, 'mobile.png') });
    }
    await page.keyboard.press('Escape');
    await reloaded.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => document.activeElement.getAttribute('aria-label') === '账号菜单');
    await mobileDialog.getByRole('button', { name: '关闭个人偏好' }).click();
    assert.deepEqual(await readPreferences(owner), defaults);
    assert.deepEqual(await json(desktop, '/v1/profile'), writerProfile);
    console.log('PASS Chromium desktop, mobile, keyboard, save progress, failure/retry, reload, two sessions, account isolation and validation.');

    const model = { id: 'chat', name: 'Preferences', enabled: true, webTools: true,
      contextWindow: 14000, outputReserve: 512, tokenizer: 'utf8' };
    const draft = await saveDraft([...baseline.draft.providers, {
      id: cc, name: 'Preferences Chat Completions', protocol: 'openai-compatible', baseUrl: mock + '/a/v1', webTools: 'deepseek',
      models: [{ ...model, upstreamModel: 'context-preferences' }],
    }, {
      id: responses, name: 'Preferences Responses', protocol: 'openai-responses', baseUrl: mock + '/vendor/responses/v1',
      webTools: 'openai', models: [{ ...model, upstreamModel: 'responses-chat' }],
    }], { [cc]: 'local-mock-key', [responses]: 'local-mock-key-responses' });
    await json(owner, configPath + '/publish', { method: 'POST', status: 201,
      data: { revision: draft.revision, expectedActiveVersionId: baseline.activeVersionId, reason: 'Profile preferences fixture' } });

    // The first turn occupies the test worker's only slot while the account and prompts change.
    const heldQuestion = 'context-hold profile ' + fixture;
    const held = await submit(heldQuestion);
    const first = await findChat(heldQuestion);
    const originalStyle = (await source('profile-style-concise.txt')).trim();
    const zh = (await source('profile-language-zh-CN.txt')).trim();
    const expected = await render({ formOfAddress: '林老师', responseStyle: originalStyle, replyLanguage: zh });
    assert.equal(first.messages[0].content, expected);
    const queuedQuestion = 'profile queued ' + fixture;
    const key = randomUUID();
    const queued = await submit(queuedQuestion, {}, undefined, key);
    assert.equal(sql("SELECT status FROM conversation_turns WHERE id='" + queued.turnId + "'"), 'queued',
      'start auth-test with CONVERSATION_WORKER_CONCURRENCY=1 to test a turn that stays queued');
    assert.deepEqual(await patch(phone, { formOfAddress: '', responseStyle: 'professional' }),
      { ...changed, replyLanguage: 'zh-CN' });
    assert.deepEqual(await patch(phone, { replyLanguage: 'en' }), changed);
    assert.deepEqual(await readPreferences(owner), defaults);

    const releaseDir = join(dir, 'release');
    await cp(originPrompts, releaseDir, { recursive: true });
    const professional = 'Use the precise verification voice for fixture ' + fixture + '.';
    await writeFile(join(releaseDir, 'profile-style-professional.txt'), professional);
    await writeFile(join(releaseDir, 'profile-preferences.txt'), 'Missing placeholder');
    assert.notEqual(spawnSync(promptBin, ['publish', releaseDir], { env }).status, 0);
    assert.equal(prompts('current').version, promptBaseline);
    await writeFile(join(releaseDir, 'profile-preferences.txt'), await source('profile-preferences.txt'));
    const published = prompts('publish', releaseDir).version;
    assert.notEqual(published, promptBaseline);
    assert.deepEqual(await submit(queuedQuestion, {}, undefined, key), queued);
    await release();
    await finish(held.id, held);
    await finish(queued.id, queued);
    const queuedCall = await findChat(queuedQuestion);
    assert.equal(queuedCall.messages[0].content, expected);
    assertBudget(queued, expected, [queuedQuestion]);

    await setBuiltinFixtureKey(owner, user);
    // Keep a numeric-only fixture ID from being treated as a phone number by Intent.
    const webQuestion = 'profile web search fixture' + fixture;
    const web = await submit(webQuestion, {}, held.id);
    await finish(held.id, web);
    const webCall = await findChat(webQuestion);
    const en = (await source('profile-language-en.txt')).trim();
    const updated = await render({ responseStyle: professional, replyLanguage: en });
    assert.equal(webCall.messages[0].content, updated);
    assert.equal(webCall.tools, undefined);
    assert.ok(webCall.messages.some(({ content }) => content.includes('DeepSeek fixture search evidence')));
    assertBudget(web, updated, webCall.messages.slice(1).map(({ content }) => content));

    const responsePreferences = { ...changed, formOfAddress: '小林' };
    assert.deepEqual(await patch(desktop, { formOfAddress: responsePreferences.formOfAddress }), responsePreferences);
    const responsePrompt = await render({ formOfAddress: '小林', responseStyle: professional, replyLanguage: en });
    const nextQuestion = '请用简体中文和轻松的语气回复 ' + fixture;
    const next = await submit(nextQuestion, { modelId: responsesId }, held.id);
    await finish(held.id, next);
    const responseCall = await until('Responses request', async () => (await requests('/responses-fixture-calls'))
      .find(({ stream, input }) => stream && input.at(-1).content === nextQuestion));
    assert.equal(responseCall.instructions, responsePrompt);
    assert.ok(responseCall.instructions.includes("current message explicitly requests a language or style"));
    assert.equal(responseCall.tools, undefined);
    const priorSources = webCall.messages.filter(({ content }) => content.startsWith('External web sources'));
    const replayedSources = responseCall.input.filter(({ content }) => content.startsWith('External web sources'));
    assert.ok(priorSources.length > 0);
    assert.deepEqual(replayedSources.map(({ content }) => content), priorSources.map(({ content }) => content));
    assert.ok(responseCall.input.some(({ content }) => content === heldQuestion));
    assertBudget(next, responsePrompt, responseCall.input.map(({ content }) => content));

    // Historical Redis releases may lack the entire preference prompt group.
    const legacyDir = join(dir, 'legacy');
    await mkdir(legacyDir);
    await writeFile(join(legacyDir, 'system.txt'), await source('system.txt'));
    await writeFile(join(legacyDir, 'context-summary.txt'), await source('context-summary.txt'));
    const legacy = prompts('publish', legacyDir).version;
    assert.notEqual(legacy, published);
    const older = await submit('profile legacy bundle ' + fixture, {}, held.id);
    await finish(held.id, older);
    const legacyCall = await findChat('profile legacy bundle ' + fixture);
    assert.equal(legacyCall.messages[0].content,
      await render({ formOfAddress: '小林', responseStyle: (await source('profile-style-professional.txt')).trim(), replyLanguage: en }));

    const reset = await open(mobile);
    await assertForm(reset, responsePreferences);
    await reset.getByRole('button', { name: '恢复默认' }).click();
    await reset.getByRole('status').getByText('已恢复默认偏好。').waitFor();
    await assertForm(reset, defaults);
    assert.deepEqual(await readPreferences(desktop), defaults);
    const clearedQuestion = 'profile reset ' + fixture;
    const cleared = await submit(clearedQuestion, {}, held.id);
    await finish(held.id, cleared);
    assert.equal((await findChat(clearedQuestion)).messages[0].content, await source('system.txt'));
    const titlePrompt = await source('conversation-title.txt');
    await until('title uses its own prompt', async () => (await chatCalls()).find((call) =>
      !call.stream && call.messages.at(-1).content.includes(heldQuestion) &&
      call.messages[0].content === titlePrompt));
    console.log('PASS queue snapshot, idempotent replay, exact budget and upstream prompt, Chat Completions and Responses web tools, prompt hot reload, title isolation, legacy prompts and reset.');
  } finally {
    await release();
    prompts('rollback', promptBaseline);
    await patch(desktop, initial);
    const { activeVersionId, draft } = await json(owner, configPath);
    if (activeVersionId !== baseline.activeVersionId) {
      await json(owner, configPath + '/rollback', { method: 'POST', status: 201,
        data: { expectedActiveVersionId: activeVersionId, targetVersionId: baseline.activeVersionId, reason: 'Restore preferences test baseline' } });
    }
    if (draft.revision !== baseline.draft.revision) await saveDraft(baseline.draft.providers);
  }
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
