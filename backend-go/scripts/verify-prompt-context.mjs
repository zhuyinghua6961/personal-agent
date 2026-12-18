import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { goRoot, localConfig, pgBin } from './local-config.mjs';
import { until } from '../../deploy/local/support.mjs';

const target = localConfig('auth-test');
const { user, admin, mock } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const dir = await mkdtemp(join(tmpdir(), 'personal-agent-prompts-'));
const id = randomUUID().slice(0, 8);
const providerId = 'context-' + id;
const model = (name) => providerId + '/' + name;
const conversationPath = '/v1/conversations';
const mockHeaders = { Authorization: 'Bearer local-mock-key' };
const env = { ...process.env, REDIS_URL: 'redis://127.0.0.1:' + target.ports.redis };
const command = join(target.state, 'bin/prompts');
const prompts = (...args) => JSON.parse(execFileSync(command, args, { env, encoding: 'utf8' }));
const calls = async () => (await fetch(mock + '/context-calls', { headers: mockHeaders })).json();
const noKey = ({ hasApiKey, ...provider }) => provider;
const trace = (turnId) => JSON.parse(execFileSync(join(pgBin(), 'psql'), [target.dsn, '-Atc',
  "SELECT json_build_object('version',prompt_version,'budget',context_budget) FROM conversation_turns WHERE id='" + turnId + "'"],
{ encoding: 'utf8' }));

try {
  clearLoginLimits(target);
  const owner = await browser.newContext({ ignoreHTTPSErrors: true });
  const member = await browser.newContext({ ignoreHTTPSErrors: true });
  await login(await owner.newPage(), target, 'owner', { entry: '/models', destination: '/models' });
  const page = await member.newPage();
  await login(page, target, 'user');
  const keepAlive = (context, origin) => api(context, origin, '/v1/session/activity', { method: 'POST', status: 204 });
  const adminCall = async (path = '', method = 'GET', data, status = 200) => {
    await keepAlive(owner, admin);
    return (await api(owner, admin, '/v1/admin/model-config' + path, { method, data, status })).json();
  };
  const baseline = await adminCall();
  let { draft, activeVersionId } = baseline;
  const initial = prompts('current').version;
  // Use a fixed-size system prompt so production prompt changes do not move the compaction boundary under test.
  const system = 'You are a test assistant. Keep track of the fixture identifier across turns.\n' +
    'Context budget fixture. '.repeat(23) + 'End fixture.\n';
  await copyFile(join(goRoot, 'internal/prompts/context-summary.txt'), join(dir, 'context-summary.txt'));
  const systemA = system + ' Test prompt A ' + id + '\n';
  const systemB = system + ' Test prompt B ' + id + '\n';
  const put = async (providers, credentials) => {
    draft = await adminCall('/draft', 'PUT', { revision: draft.revision, providers: providers.map(noKey), credentials });
  };
  const submit = async (name, content, conversation, key = randomUUID()) => {
    await keepAlive(member, user);
    const path = conversation ? conversationPath + '/' + conversation + '/turns' : conversationPath;
    return (await api(member, user, path, { method: 'POST', status: 202, headers: { 'Idempotency-Key': key },
      data: { modelId: model(name), content } })).json();
  };
  const detail = async (conversation) => (await api(member, user, conversationPath + '/' + conversation)).json();
  const finished = (conversation, turn, status = 'completed') => until('turn ' + turn.turnId, async () => {
    const assistant = (await detail(conversation)).messages.find(({ id }) => id === turn.assistantMessageId);
    if (!assistant || ['queued', 'generating'].includes(assistant.status)) return false;
    assert.equal(assistant.status, status, JSON.stringify(assistant.error));
    return assistant;
  }, { timeout: 12_000 });
  const findCall = (content) => until('provider request ' + content, async () =>
    (await calls()).find((call) => call.stream && call.messages.at(-1).content === content), { timeout: 7000 });
  const assertRoles = (request, roles) => assert.deepEqual(request.messages.map(({ role }) => role), roles);

  try {
    await put([...draft.providers, {
      id: providerId, name: 'Context verification', protocol: 'openai-compatible', baseUrl: mock + '/a/v1',
      models: [
        { id: 'large', name: 'Large window', upstreamModel: 'context-large', enabled: true, contextWindow: 12000, outputReserve: 512 },
        { id: 'small', name: 'Small window', upstreamModel: 'context-small', enabled: true, contextWindow: 1980, outputReserve: 256 },
        { id: 'minimum', name: 'Minimum input', upstreamModel: 'context-minimum', enabled: true,
          minimumInputTokens: 301, minimumInputScope: 'upstream' },
      ],
    }], { [providerId]: 'local-mock-key' });
    ({ versionId: activeVersionId } = await adminCall('/publish', 'POST',
      { revision: draft.revision, reason: 'Prompt context regression', expectedActiveVersionId: activeVersionId }, 201));

    await writeFile(join(dir, 'system.txt'), systemA);
    const a = prompts('publish', dir).version;
    assert.deepEqual(prompts('publish', dir), { version: a, changed: false });
    const firstQuestion = 'context-hold ' + id + ' The identifier is orchid-73. ' + 'More history. '.repeat(44);
    const first = await submit('large', firstQuestion);
    const processing = await findCall(firstQuestion);
    assertRoles(processing, ['system', 'user']);
    assert.equal(processing.messages[0].content, systemA);

    const queuedQuestion = 'Queued during release ' + id;
    const key = randomUUID();
    const queued = await submit('large', queuedQuestion, undefined, key);
    assert.equal((await detail(queued.id)).messages.at(-1).status, 'queued');
    await writeFile(join(dir, 'system.txt'), systemB);
    const b = prompts('publish', dir).version;
    assert.notEqual(b, a);
    const replay = await submit('large', queuedQuestion, undefined, key);
    assert.deepEqual(replay, queued);
    await writeFile(join(dir, 'system.txt'), Buffer.from([0xff]));
    assert.equal(spawnSync(command, ['publish', dir], { env }).status, 1);
    assert.equal(prompts('current').version, b);
    await fetch(mock + '/context-release', { method: 'POST', headers: mockHeaders });
    await finished(first.id, first);
    await finished(queued.id, queued);
    assert.equal((await findCall(queuedQuestion)).messages[0].content, systemA);
    assert.equal(trace(first.turnId).version, a);
    assert.equal(trace(queued.turnId).version, a);

    const followup = 'What was the identifier? ' + id;
    const second = await submit('large', followup, first.id);
    assert.equal((await finished(first.id, second)).content, 'The answer is orchid-73.');
    const followupRequest = await findCall(followup);
    assertRoles(followupRequest, ['system', 'user', 'assistant', 'user']);
    assert.equal(followupRequest.messages[0].content, systemB);
    assert.equal(followupRequest.messages[1].content, firstQuestion);
    assert.equal(followupRequest.max_tokens, 512);
    assert.equal(trace(second.turnId).version, b);

    assert.deepEqual(prompts('rollback', a), { version: a, changed: true });
    assert.equal(prompts('history')[0].action, 'rollback');
    const recentQuestion = 'An additional full turn with context-summary-failure ' + id + ' ' + 'Filler history. '.repeat(40);
    const third = await submit('large', recentQuestion, first.id);
    await finished(first.id, third);
    assert.equal((await findCall(recentQuestion)).messages[0].content, systemA);

    const compactQuestion = 'Recall the identifier after changing models. ' + id;
    const compact = await submit('small', compactQuestion, first.id);
    assert.equal((await finished(first.id, compact)).content, 'The answer is orchid-73.');
    const compactRequest = await findCall(compactQuestion);
    assert.equal(compactRequest.model, 'context-small');
    assert.equal(compactRequest.max_tokens, 256);
    assertRoles(compactRequest, ['system', 'user', 'user', 'assistant', 'user']);
    assert.match(compactRequest.messages[1].content, /historical background.*\n.*orchid-73/);
    assert.equal(compactRequest.messages[2].content, recentQuestion);
    assert.equal(compactRequest.messages.at(-1).content, compactQuestion);
    const summaryCalls = (await calls()).filter((call) => !call.stream && call.model === 'context-small' &&
      call.messages.at(-1).content.includes(id));
    const transcripts = summaryCalls.map((call) => {
      assertRoles(call, ['system', 'user']);
      assert.match(call.messages[0].content, /Update the conversation memory/);
      return JSON.parse(call.messages[1].content).transcript;
    });
    // The follow-up reserve also tries to summarize the recent turn. The mock
    // rejects that batch, so the first two turns stay summarized and the third
    // stays in the answer context as raw history.
    assert.equal(transcripts.length, 2);
    assert.deepEqual(transcripts[0].map(({ role }) => role), ['user', 'assistant', 'user', 'assistant']);
    assert.equal(transcripts[0][0].content, firstQuestion);
    assert.equal(transcripts[0][2].content, followup);
    assert.deepEqual(transcripts[1], [{ role: 'user', content: recentQuestion }]);
    const compactTrace = trace(compact.turnId);
    assert.equal(compactTrace.budget.summaryStatus, 'fallback');
    assert.equal(compactTrace.budget.contextWindow, 1980);
    assert.equal(compactTrace.budget.summaryThroughMessageId, second.assistantMessageId);
    assert.ok(compactTrace.budget.inputTokensEstimate <= compactTrace.budget.inputLimit);
    const raw = (await detail(first.id)).messages;
    assert.equal(raw.length, 8);
    assert.equal(raw[0].content, firstQuestion);
    assert.equal(raw[2].content, followup);
    assert.equal(raw[6].content, compactQuestion);

    const longHistory = 'Another full turn ' + id + ' ' + 'Old text. '.repeat(100);
    const fifth = await submit('large', longHistory, first.id);
    await finished(first.id, fifth);
    const fallbackQuestion = 'Recall the identifier while the summary provider returns an error. ' + id;
    const fallback = await submit('small', fallbackQuestion, first.id);
    assert.equal((await finished(first.id, fallback)).content, 'The answer is orchid-73.');
    const fallbackTrace = trace(fallback.turnId).budget;
    assert.equal(fallbackTrace.summaryStatus, 'fallback');
    assert.equal(fallbackTrace.summaryThroughMessageId, compactTrace.budget.summaryThroughMessageId);
    assert.match((await findCall(fallbackQuestion)).messages[1].content, /historical background.*\n.*orchid-73/);

    const oversizedQuestion = 'x'.repeat(3100);
    const oversized = await submit('small', oversizedQuestion, first.id);
    assert.equal((await finished(first.id, oversized, 'failed')).error.code, 'CONTEXT_LIMIT');
    assert.equal((await detail(first.id)).messages.at(-2).content, oversizedQuestion);
    assert.ok(!(await calls()).some((call) => call.messages.at(-1).content === oversizedQuestion));

    const minQuestion = 'Minimum input ' + id;
    await page.reload();
    await page.getByRole('combobox', { name: '模型' }).selectOption(model('minimum'));
    await page.getByRole('textbox', { name: '消息' }).fill(minQuestion);
    await page.getByRole('button', { name: '发送' }).click();
    const hint = '模型要求更长的输入，请补充问题细节，或切换模型。';
    await page.getByText(hint, { exact: true }).waitFor();
    await page.reload();
    await page.getByRole('button', { name: minQuestion, exact: true }).click();
    await page.getByText(hint, { exact: true }).waitFor();
    assertRoles(await findCall(minQuestion), ['system', 'user']);
    console.log('Passed prompt hot publish, invalid publish, rollback, queue and replay pinning, follow-up roles, summary coverage and fallback, model switch, original history, full current question, and persisted minimum-input guidance.');
  } finally {
    await fetch(mock + '/context-release', { method: 'POST', headers: mockHeaders });
    prompts('rollback', initial);
    if (activeVersionId !== baseline.activeVersionId) await adminCall('/rollback', 'POST',
      { targetVersionId: baseline.activeVersionId, reason: 'Restore context test baseline', expectedActiveVersionId: activeVersionId }, 201);
    await put(baseline.draft.providers);
  }
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
