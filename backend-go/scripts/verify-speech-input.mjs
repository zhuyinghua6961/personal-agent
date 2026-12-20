import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login, setBuiltinFixtureKey } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const origin = target.origins.user;
const path = '/v1/speech/transcriptions';
const fixturePath = fileURLToPath(new URL('../internal/backend/builtin_asr_sample.wav', import.meta.url));
const browser = await chromium.launch({
  executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--use-file-for-fake-audio-capture=' + fixturePath],
});
const screenshotDir = process.env.ASR_REVIEW_DIR;
const transcript = '请整理今天的笔记。';
const initialDraft = '保留这段草稿。';

try {
  clearLoginLimits(target);
  const admin = await browser.newContext({ ignoreHTTPSErrors: true });
  const adminPage = await admin.newPage();
  await login(adminPage, target, 'owner', { entry: '/builtin-tools', destination: '/builtin-tools' });
  await setBuiltinFixtureKey(admin, origin);
  const user = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    ignoreHTTPSErrors: true,
    permissions: ['microphone'],
  });
  const page = await user.newPage();
  await login(page, target, 'user');
  await page.evaluate(() => {
    // Use the engine's media capture. Keep track references to check disposal.
    window.testTracks = [];
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (...args) => {
      if (window.testMicError) throw new DOMException('', window.testMicError);
      const stream = await capture(...args);
      window.testTracks.push(...stream.getTracks());
      return stream;
    };
  });

  const submitAudio = (context, buffer, mimeType = 'audio/wav') => context.request.post(origin + path, {
    headers: { Origin: origin },
    multipart: { file: { name: 'speech.fake', mimeType, buffer } },
  });
  const anonymous = await browser.newContext({ ignoreHTTPSErrors: true });
  const sample = await readFile(fixturePath);
  // Check the session guard without a concurrent upload. Vite's local proxy
  // can surface a socket reset while forwarding a body rejected before parsing.
  assert.equal((await anonymous.request.post(origin + path, { headers: { Origin: origin } })).status(), 401);
  const mislabeled = await submitAudio(user, sample, 'application/octet-stream');
  assert.equal(mislabeled.status(), 200);
  assert.deepEqual(await mislabeled.json(), { requestId: 'asr-fixture', text: transcript, durationMs: 800 });
  const long = Buffer.alloc(44 + 120 * 32_000 + 2);
  sample.copy(long, 0, 0, 36);
  long.writeUInt32LE(long.length - 8, 4);
  long.write('data', 36);
  long.writeUInt32LE(long.length - 44, 40);
  // Use a known simple PCM header, since fixture encoders can emit extra chunks.
  long.writeUInt32LE(16, 16);
  for (const [bytes, marker, status, code] of [
    [Buffer.from('fake sound'), '', 400, 'ASR_INVALID_AUDIO'],
    [Buffer.alloc((8 << 20) + 1), '', 413, 'ASR_FILE_TOO_LARGE'],
    [long, '', 400, 'ASR_DURATION_LIMIT'],
    ...[['RATE', 429, 'ASR_RATE_LIMITED'], ['TIME', 504, 'ASR_TIMEOUT'], ['NONE', 422, 'ASR_EMPTY']]
      .map(([marker, status, code]) => [Buffer.from(sample), marker, status, code]),
  ]) {
    if (marker) bytes.write(marker, 44);
    const response = await submitAudio(user, bytes);
    assert.equal(response.status(), status);
    assert.equal((await response.json()).error.code, code);
  }

  const mic = page.getByRole('button', { name: '语音输入', exact: true });
  const stop = page.getByRole('button', { name: '结束', exact: true });
  const draft = page.getByRole('textbox', { name: '消息', exact: true });
  const addAttachment = async () => {
    await page.locator('.composer input[type=file]').setInputFiles({
      name: 'meeting.txt', mimeType: 'text/plain', buffer: Buffer.from('会议笔记'),
    });
    await page.getByText('待发送', { exact: true }).waitFor();
  };
  const stopped = () => page.waitForFunction(() => window.testTracks.length > 0 &&
    window.testTracks.every(({ readyState }) => readyState === 'ended'));
  await draft.fill(initialDraft);
  await addAttachment();

  assert.equal(await page.evaluate(() => window.testTracks.length), 0);
  await mic.focus();
  await page.keyboard.press('Enter');
  await stop.waitFor();
  assert.equal(await stop.evaluate((button) => button === document.activeElement), true);
  await page.waitForFunction(() => document.querySelector('.composer-voice-time')?.textContent === '00:01');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (screenshotDir) await page.screenshot({ path: join(screenshotDir, 'desktop.png') });
  await page.keyboard.press('Space');
  await page.getByText('转写已加入草稿。', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), initialDraft + '\n' + transcript);
  assert.equal(await draft.evaluate((element) => element === document.activeElement), true);
  await stopped();
  await page.getByText('待发送', { exact: true }).waitFor();
  await draft.fill(initialDraft + '\n' + transcript + ' 只保留重点。');
  const sent = page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/conversations' &&
    response.request().method() === 'POST');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const response = await sent;
  assert.equal(response.status(), 202);
  const message = response.request().postDataJSON();
  assert.equal(message.content, initialDraft + '\n' + transcript + ' 只保留重点。');
  assert.equal(message.attachmentIds.length, 1);
  const conversation = (await response.json()).id;
  await page.getByText('只保留重点。', { exact: false }).first().waitFor();

  await page.getByRole('button', { name: '新建对话' }).click();
  await draft.fill(initialDraft);
  await mic.click();
  await stop.waitFor();
  await page.keyboard.press('Escape');
  await page.getByText('已取消语音输入。', { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), initialDraft);
  assert.equal(await mic.evaluate((button) => button === document.activeElement), true);
  await stopped();

  // Hold a genuine upstream response until the user switches conversations.
  let release;
  let markIntercepted;
  const waiting = new Promise((resolve) => { release = resolve; });
  const intercepted = new Promise((resolve) => { markIntercepted = resolve; });
  await page.route('**' + path, async (route) => {
    const upstream = await route.fetch();
    markIntercepted();
    await waiting;
    await route.fulfill({ response: upstream }).catch(() => {});
  });
  await mic.click();
  await stop.waitFor();
  await page.waitForFunction(() => document.querySelector('.composer-voice-time')?.textContent === '00:01');
  await stop.click();
  await intercepted;
  await page.getByText('正在转写…', { exact: true }).waitFor();
  await page.locator('.history-entry').filter({ hasText: '保留这段草稿' }).first().click();
  await draft.fill('当前会话的新草稿');
  release();
  await page.unrouteAll({ behavior: 'wait' });
  assert.equal(await draft.inputValue(), '当前会话的新草稿');
  await stopped();
  const detail = await api(user, origin, '/v1/conversations/' + conversation);
  assert.ok((await detail.json()).messages.some(({ content }) => content.includes('只保留重点。')));

  for (const [error, label] of [['NotAllowedError', '麦克风权限未开启'], ['NotFoundError', '麦克风不可用']]) {
    await page.evaluate((name) => { window.testMicError = name; }, error);
    await mic.click();
    await page.getByRole('alert').filter({ hasText: label }).waitFor();
    assert.equal(await draft.inputValue(), '当前会话的新草稿');
  }
  console.log('PASS desktop Chromium microphone capture, draft and attachment preservation, editing and sending, cancel, track disposal, and late response after switching.');
} finally {
  await browser.close();
}
