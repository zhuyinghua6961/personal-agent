import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, builtinFixtureKey, builtinPath, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user, mock } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const context = () => browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
const artifacts = await mkdtemp(join(tmpdir(), 'pa-builtin-tools-'));
const rotated = builtinFixtureKey + '-next';
const conversations = '/v1/conversations';
const json = async (session, path, options) => (await api(session, user, path, options)).json();
const fixtureCalls = async () => (await fetch(mock + '/builtin-fixture-calls', {
  headers: { Authorization: 'Bearer local-mock-key' },
})).json();

try {
  clearLoginLimits(target);
  const owner = await context(), operator = await context(), writer = await context();
  const admin = await owner.newPage(), readonly = await operator.newPage(), chat = await writer.newPage();
  const entry = { entry: '/builtin-tools', destination: '/builtin-tools' };
  await login(admin, target, 'owner', entry);
  await login(readonly, target, 'operator', entry);
  await login(chat, target, 'user');
  const state = () => json(owner, builtinPath);
  const ask = async (content, fields = {}) => {
    const turn = await json(writer, conversations, { method: 'POST', status: 202,
      headers: { 'Idempotency-Key': randomUUID() }, data: { content, modelId: 'mock-b/chat', ...fields } });
    for (let attempt = 0; attempt < 120; attempt++) {
      const detail = await json(writer, conversations + '/' + turn.id);
      const answer = detail.messages.find(({ id }) => id === turn.assistantMessageId);
      if (answer?.status === 'completed') return { turn, answer };
      assert.notEqual(answer?.status, 'failed', JSON.stringify(answer?.error));
      await delay(150);
    }
    assert.fail('Built-in tool turn did not finish');
  };
  const beforeChat = (await fixtureCalls()).length;
  const { answer: plain } = await ask('把问候写得礼貌些', { webEnabled: true });
  assert.equal(plain.web, undefined);
  assert.ok(plain.content.includes('Mock B'));
  assert.equal((await fixtureCalls()).length, beforeChat);
  const noKey = !(await state()).hasApiKey;
  assert.equal((await json(writer, '/v1/models')).webAvailable, !noKey);
  if (noKey) {
    const { answer } = await ask('fixture-missing-key', { webEnabled: false });
    assert.equal(answer.web.errorCode, 'BUILTIN_KEY_REQUIRED');
    assert.deepEqual(answer.web.calls, []);
    assert.ok(answer.content.includes('Mock B'));
  }
  await readonly.getByRole('heading', { name: '能力与测试' }).waitFor();
  assert.equal(await readonly.getByRole('button', { name: '保存密钥' }).count(), 0);
  await api(operator, user, builtinPath + '/credential', { method: 'PUT', data: { apiKey: builtinFixtureKey }, status: 403 });
  await api(operator, user, builtinPath + '/asr/test', { method: 'POST', data: {}, status: 403 });

  const keyForm = admin.getByRole('region', { name: 'DeepSeek 官方 API Key' });
  const keyInput = keyForm.locator('input[type=password]');
  const save = async (key) => {
    await keyInput.fill(key);
    const response = admin.waitForResponse((res) => new URL(res.url()).pathname === builtinPath &&
      res.request().method() === 'GET');
    await keyForm.getByRole('button', { name: '保存密钥' }).click();
    assert.equal((await response).status(), 200);
    await admin.getByText('密钥设置已保存。', { exact: true }).waitFor();
    assert.equal(await keyInput.inputValue(), '');
  };
  const test = async (label, kind) => {
    const result = admin.waitForResponse((res) => new URL(res.url()).pathname === builtinPath + '/' + kind + '/test');
    await admin.getByRole('button', { name: '测试' + label, exact: true }).click();
    const response = await result;
    assert.equal(response.status(), 200);
    const body = await response.json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(body.currentCredential, true);
    await admin.getByText(label + '测试通过。', { exact: true }).waitFor();
  };
  await save(builtinFixtureKey);
  assert.equal((await json(writer, '/v1/models')).webAvailable, true);
  await test('OCR', 'ocr');
  await test('语音识别', 'asr');
  await test('网页搜索', 'search');
  await test('网页抓取', 'fetch');
  let results = await state();
  assert.equal(results.tests.length, 4);
  assert.ok(results.tests.every(({ currentCredential }) => currentCredential));
  assert.doesNotMatch(JSON.stringify(results), /local-mock-key|credentialRef/);
  await save('');
  assert.equal((await state()).tests.find(({ kind }) => kind === 'ocr').currentCredential, true);
  await test('网页搜索', 'search');
  assert.equal((await fixtureCalls()).at(-1).revision, 1);
  await save(rotated);
  assert.ok((await state()).tests.every(({ currentCredential }) => !currentCredential));
  await test('网页抓取', 'fetch');
  assert.equal((await fixtureCalls()).at(-1).revision, 2);
  const audit = await json(owner, '/v1/admin/audit-events?action=builtin_tools.credential_update');
  assert.ok(audit.items.length >= 2);
  assert.doesNotMatch(JSON.stringify(audit), /local-mock-key|credentialRef/);

  const scan = fileURLToPath(new URL('./fixtures/documents/scan.pdf', import.meta.url));
  const pdf = join(artifacts, 'two-pages.pdf');
  execFileSync('pdfunite', [scan, scan, pdf]);
  const upload = await writer.request.post(user + '/v1/attachments/drafts', {
    headers: { Origin: user, 'Idempotency-Key': randomUUID() },
    multipart: { file: { name: 'two-pages.pdf', mimeType: 'application/pdf', buffer: await readFile(pdf) } },
  });
  assert.equal(upload.status(), 201, await upload.text());
  const file = await upload.json();

  const before = (await fixtureCalls()).length;
  const { answer, turn } = await ask('Read scan and fetch https://example.com/read', { attachmentIds: [file.id] });
  const calls = (await fixtureCalls()).slice(before);
  assert.deepEqual(calls.map(({ kind, revision }) => [kind, revision]), [['ocr', 2], ['ocr', 2], ['fetch', 2]]);
  assert.deepEqual(calls[0].input, { mediaType: 'image/jpeg', purpose: 'text_recognition' });
  assert.deepEqual(calls[2].input, { url: 'https://example.com/read' });
  for (const page of [1, 2]) {
    const { segment } = await json(writer, conversations + '/' + turn.id + '/files/' + file.id + '/document/segments/p' + page + '-1');
    assert.equal(segment.page, page);
    assert.match(segment.text, /Title\nHarbor OCR checkpoint/);
    assert.doesNotMatch(segment.text, /｜box｜/);
  }
  assert.ok(answer.content.includes('Mock B'));
  assert.equal(answer.web.sources[0].url, 'https://example.com/read');
  const traces = '/v1/admin/conversation-traces';
  const trace = await json(owner, traces + '/' + turn.turnId);
  assert.deepEqual(trace.steps.filter(({ providerId }) => providerId === 'builtin-deepseek')
    .map(({ kind, status }) => [kind, status]), [['ocr', 'completed'], ['ocr', 'completed'], ['web_fetch', 'completed']]);
  assert.ok(trace.steps.filter(({ providerId }) => providerId === 'builtin-deepseek')
    .every(({ durationMs }) => Number.isInteger(durationMs)));
  await chat.goto(user + '/?conversation=' + turn.id + '&attachment=' + file.id);
  await chat.getByText('执行过程', { exact: true }).click();
  await chat.getByRole('button', { name: '链接读取来源', exact: true }).first().click();
  const preview = chat.getByRole('dialog', { name: '链接读取来源' });
  await preview.getByText('DeepSeek fixture fetch evidence', { exact: true }).waitFor();
  await preview.getByRole('button', { name: '关闭网页资料' }).click();
  await admin.getByRole('link', { name: '对话轨迹', exact: true }).click();
  const traceRow = admin.getByRole('row').filter({ hasText: 'Read scan and fetch https://example.com/read' }).first();
  await traceRow.getByRole('link', { name: '查看轨迹' }).click();
  const fetchStep = trace.steps.find(({ kind }) => kind === 'web_fetch');
  const fetchEvent = admin.locator('[id="' + turn.turnId + '-step-' + fetchStep.id + '"]');
  await fetchEvent.click();
  await admin.getByText('DeepSeek 官方', { exact: true }).waitFor();

  for (const [question, code] of [
    ['fixture-no-results', ''], ['fixture-rate-limit', 'BUILTIN_RATE_LIMITED'],
    ['读取 https://example.com/fetch-failed', 'BUILTIN_FETCH_FAILED'],
  ]) {
    const { answer } = await ask(question);
    assert.equal(answer.web.calls.length, 1);
    assert.equal(answer.web.calls[0].errorCode, code);
    assert.equal(answer.web.calls[0].status, code ? 'failed' : 'completed');
    assert.deepEqual(answer.web.sources, []);
    assert.ok(answer.content.includes('Mock B'));
  }

  if (process.env.BUILTIN_REVIEW_DIR) {
    await admin.goto(user + '/admin/builtin-tools');
    await admin.getByRole('heading', { name: '能力与测试' }).waitFor();
    await admin.screenshot({ path: join(process.env.BUILTIN_REVIEW_DIR, 'desktop.png'), fullPage: true });
    await admin.setViewportSize({ width: 375, height: 820 });
    assert.ok(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await admin.screenshot({ path: join(process.env.BUILTIN_REVIEW_DIR, 'mobile.png'), fullPage: true });
  }
  console.log('PASS owner UI, permissions, credential retention and rotation, per-tool results, two-page scan, citations, traces, empty search, rate limit and fetch failure.');
} finally {
  await browser.close();
  await rm(artifacts, { recursive: true, force: true });
}
