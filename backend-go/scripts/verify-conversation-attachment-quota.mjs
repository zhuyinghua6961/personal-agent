import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = (width = 1280) => browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 850 } });
const owner = await device();
const reader = await device(390);
const second = await device();
const page = await reader.newPage();
const admin = await owner.newPage();
const settings = '/v1/admin/conversation-attachment-settings';
const modelConfig = '/v1/admin/model-config';
const conversations = '/v1/conversations';
const quotaPath = '/v1/attachments/quota';
const json = async (context, path, options) => (await api(context, user, path, options)).json();
const txt = (name, content) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
const screenshot = await readFile(new URL('./fixtures/attachment-qa/error.png', import.meta.url));
const image = (name) => ({ name, mimeType: 'image/png', buffer: screenshot });
const filler = (ordinal) => txt(`padding-${ordinal}.bin`, 'Fixture padding');
let base;
let initial;
let initialModels;
let activeVersion;

function postFile(context, path, file) {
  return context.request.post(user + path, { headers: { Origin: user, 'Idempotency-Key': randomUUID() }, multipart: { file } });
}

async function stage(file) {
  const response = await postFile(reader, '/v1/attachments/drafts', file);
  assert.equal(response.status(), 201, await response.text());
  return (await response.json()).id;
}

function postTurn(context, path, content, attachmentIds = [], extra = {}, key = randomUUID()) {
  return context.request.post(user + path, {
    headers: { Origin: user, 'Idempotency-Key': key },
    data: { content, modelId: 'mock-a/chat', attachmentIds, timeZone: 'Asia/Shanghai', ...extra },
  });
}

async function answer(turn) {
  for (let i = 0; i < 240; i++) {
    const detail = await json(reader, base);
    const message = detail.messages.find(({ id }) => id === turn.assistantMessageId);
    if (message?.status === 'completed' || message?.status === 'failed') {
      assert.equal(message.status, 'completed', JSON.stringify(message.error));
      return message;
    }
    await delay(150);
  }
  assert.fail('Assistant turn did not finish');
}

async function send(content, attachmentIds = [], extra = {}) {
  const response = await postTurn(reader, base ? base + '/turns' : conversations, extra.export ? content : 'qa-quota-stage ' + content, attachmentIds, extra);
  assert.equal(response.status(), 202, await response.text());
  const result = await response.json();
  base ??= conversations + '/' + result.id;
  return answer(result);
}

async function checkQuota(limit, remaining) {
  const query = base ? '?conversationId=' + base.split('/').at(-1) : '';
  assert.deepEqual(await json(reader, quotaPath + query), { limit, remaining });
}

async function changeLimit(limit) {
  const input = admin.getByRole('spinbutton', { name: '每个会话最多保留的上传附件数' });
  await input.fill(String(limit));
  const saved = admin.waitForResponse((res) => new URL(res.url()).pathname === settings && res.request().method() === 'PUT');
  await input.press('Enter');
  assert.equal((await saved).status(), 200);
  await admin.getByText('会话附件设置已保存。').waitFor();
}

async function recall(kind, count, ordinal, fileId, fact) {
  const content = `qa-quota-${kind} ${count} ${ordinal} ${kind === 'image' ? '图片里的报错出现在什么位置？' : '请读出之前的文件里的核验代号。'}`;
  const input = page.getByRole('textbox', { name: '消息' });
  const sent = page.waitForResponse((res) => new URL(res.url()).pathname === base + '/turns' && res.request().method() === 'POST');
  await input.fill(content);
  await input.press('Enter');
  const response = await sent;
  assert.equal(response.status(), 202, await response.text());
  const turn = await response.json();
  const message = await answer(turn);
  const trace = await json(owner, '/v1/admin/conversation-traces/' + turn.turnId);
  const selection = JSON.parse(trace.steps.find(({ kind }) => kind === 'harness').summary);
  assert.equal(selection.plan.attachmentReread, true);
  assert.deepEqual(selection.plan.attachmentIds, [fileId]);
  const firstLine = message.content.split('\n')[0];
  assert.match(firstLine, fact);
  assert.ok(firstLine.includes('attachment=' + fileId), message.content);
  if (kind === 'image') assert.ok(message.steps.some((step) => step.kind === 'vision' && step.status === 'completed'));
}

async function stageFillers(start, end) {
  const ids = [];
  for (let i = start; i <= end; i++) ids.push(await stage(filler(i)));
  return ids;
}

try {
  clearLoginLimits(target);
  await login(admin, target, 'owner', { entry: '/conversation-attachments', destination: '/conversation-attachments' });
  await admin.setViewportSize({ width: 390, height: 850 });
  await login(page, target, 'user');
  await login(await second.newPage(), target, 'user');
  initial = await json(owner, settings);
  assert.equal(initial.limit, 24);
  await checkQuota(24, 24);
  await api(reader, user, settings, { status: 403 });
  await api(owner, user, settings, { method: 'PUT', status: 400, data: { limit: 1.5, revision: initial.revision } });

  // Set up the existing local vision fixture using the same model configuration API as production.
  initialModels = await json(owner, modelConfig);
  const visionId = 'qa-vision-' + randomUUID().slice(0, 8);
  const providers = initialModels.activeConfig.providers.map(({ hasApiKey: _, ...provider }) => ({
    ...provider,
    models: provider.id !== 'mock-b' ? provider.models : [...provider.models, {
      id: visionId, upstreamModel: visionId, name: '视觉模拟模型', enabled: true, chatEnabled: false, visionPriority: 1,
    }],
  }));
  const draft = await json(owner, modelConfig + '/draft', { method: 'PUT', data: { revision: initialModels.draft.revision, providers } });
  const probe = await json(owner, modelConfig + '/draft/tests', { method: 'POST', data: {
    revision: draft.revision, modelId: 'mock-b/' + visionId, vision: true,
  } });
  assert.equal(probe.ok, true, JSON.stringify(probe));
  activeVersion = (await json(owner, modelConfig + '/publish', { method: 'POST', status: 201, data: {
    revision: draft.revision, expectedActiveVersionId: initialModels.activeVersionId, reason: 'Conversation attachment quota fixture',
  } })).versionId;

  const exported = await send('export-fixture markdown ' + randomUUID(), [await stage(filler(1))], { export: { format: 'markdown' } });
  assert.equal(exported.export?.status, 'completed');
  assert.equal(exported.artifacts.length, 1);
  await checkQuota(24, 23);
  await page.goto(user + '/?conversation=' + base.split('/').at(-1));
  const sidebarToggle = page.getByRole('button', { name: '对话侧栏', exact: true });
  await sidebarToggle.press('Enter');
  const sidebar = page.getByRole('dialog', { name: '对话侧栏' });
  await sidebar.getByText('会话上限 24 个，剩余 23 个').waitFor();
  const uploadButton = sidebar.getByRole('button', { name: '上传文件', exact: true });
  await sidebar.locator('button[aria-label="上传文件"][aria-disabled="false"]').waitFor();
  const chooser = page.waitForEvent('filechooser');
  await uploadButton.press('Enter');
  const oldFile = txt('old-note.txt', 'quota-checkpoint-OLD');
  await (await chooser).setFiles(oldFile);
  await sidebar.getByText(oldFile.name, { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '上传文件');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  const oldFileId = (await json(reader, base + '/files')).files.find(({ name }) => name === oldFile.name).id;
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '对话侧栏');

  const oldImageId = await stage(image('old-screen.png'));
  await send('存档这张截图', [oldImageId]);
  await send('补充档案第一批', await stageFillers(4, 24));
  await checkQuota(24, 0);
  const rejected = await postFile(reader, base + '/files', filler(25));
  assert.equal(rejected.status(), 409);
  assert.equal((await rejected.json()).error.code, 'ATTACHMENT_LIMIT_REACHED');
  const newFileId = await stage(txt('later-note.txt', 'quota-checkpoint-LATER'));
  const rejectedTurn = await postTurn(reader, base + '/turns', '补充档案第二批', [newFileId]);
  assert.equal(rejectedTurn.status(), 409);
  assert.equal((await rejectedTurn.json()).error.code, 'ATTACHMENT_LIMIT_REACHED');

  await changeLimit(40);
  await checkQuota(40, 16);
  await api(owner, user, settings, { method: 'PUT', status: 409, data: { limit: 24, revision: initial.revision } });
  await send('补充档案第二批', [newFileId]);
  const uploaded = await postFile(reader, base + '/files', image('later-screen.png'));
  assert.equal(uploaded.status(), 201);
  const newImageId = (await uploaded.json()).id;
  const fillers = await stageFillers(27, 39);
  await send('补充档案第三批', fillers);
  await checkQuota(40, 1);

  const finalDraft = await stage(filler(40));
  const raceKey = randomUUID();
  const [turn, direct] = await Promise.all([
    postTurn(reader, base + '/turns', 'qa-quota-stage 争抢最后一个附件名额', [finalDraft], {}, raceKey),
    postFile(second, base + '/files', txt('direct-last.bin', 'Last slot')),
  ]);
  const winningStatus = turn.status() === 202 ? 202 : 201;
  assert.deepEqual([turn.status(), direct.status()].sort(), [winningStatus, 409]);
  const loser = turn.status() === 409 ? turn : direct;
  assert.equal((await loser.json()).error.code, 'ATTACHMENT_LIMIT_REACHED');
  let last;
  if (turn.status() === 202) {
    const queued = await turn.json();
    await answer(queued);
    const replay = await postTurn(reader, base + '/turns', 'qa-quota-stage 争抢最后一个附件名额', [finalDraft], {}, raceKey);
    assert.equal(replay.status(), 202);
    assert.deepEqual(await replay.json(), queued);
    last = finalDraft;
  } else {
    last = (await direct.json()).id;
  }
  await checkQuota(40, 0);
  assert.equal((await json(reader, base + '/files')).files.length, 41);

  await page.reload();
  await recall('file', 40, 2, oldFileId, /quota-checkpoint-OLD/);
  await recall('image', 40, 3, oldImageId, /左下方/);
  await recall('file', 40, 25, newFileId, /quota-checkpoint-LATER/);
  await recall('image', 40, 26, newImageId, /左下方/);

  await changeLimit(39);
  await checkQuota(39, 0);
  await page.reload();
  await recall('file', 40, 2, oldFileId, /quota-checkpoint-OLD/);
  await recall('image', 40, 3, oldImageId, /左下方/);
  assert.deepEqual(await (await api(reader, user, base + '/files/' + oldImageId)).body(), screenshot);
  const overflowDraft = await stage(txt('freed-slot.bin', 'After deletion'));
  const closed = await postTurn(reader, base + '/turns', '额度降低后尝试附加文件', [overflowDraft]);
  assert.equal(closed.status(), 409);
  assert.equal((await closed.json()).error.code, 'ATTACHMENT_LIMIT_REACHED');
  await api(reader, user, base + '/files/' + last, { method: 'DELETE', status: 204 });
  await checkQuota(39, 0);
  await api(reader, user, base + '/files/' + fillers.at(-1), { method: 'DELETE', status: 204 });
  await checkQuota(39, 1);
  await send('用刚释放的名额附加文件', [overflowDraft]);
  await checkQuota(39, 0);

  await changeLimit(50);
  await send('补充档案第四批', await stageFillers(40, 50));
  await page.reload();
  await recall('file', 50, 2, oldFileId, /quota-checkpoint-OLD/);
  await checkQuota(50, 0);
  const fresh = second.pages()[0];
  await fresh.reload();
  await fresh.getByRole('button', { name: '添加内容', exact: true }).press('Enter');
  await fresh.getByText('会话上限 50 个，剩余 50 个').waitFor();
  await fresh.getByLabel('选择附件', { exact: true }).setInputFiles(Array.from({ length: 25 }, (_, i) => filler(i + 1)));
  await fresh.waitForFunction(() => [...document.querySelectorAll('.draft-attachment-status [role="status"]')]
    .filter((item) => item.textContent === '待发送').length === 25);
  await fresh.getByRole('textbox', { name: '消息' }).fill('qa-quota-stage 单轮提交 25 个附件');
  const created = fresh.waitForResponse((res) => new URL(res.url()).pathname === conversations && res.request().method() === 'POST');
  await fresh.getByRole('textbox', { name: '消息' }).press('Enter');
  const first = await created;
  assert.equal(first.status(), 202, await first.text());
  const newConversation = (await first.json()).id;
  assert.deepEqual(await json(second, quotaPath + '?conversationId=' + newConversation), { limit: 50, remaining: 25 });

  console.log('Verified conversation attachment quota 24 → 40 → 39 → 50, mixed uploads, generated files, last-slot race, and historical file/image Q&A.');
} finally {
  try {
    if (initial) {
      const current = await json(owner, settings);
      await json(owner, settings, { method: 'PUT', data: { limit: initial.limit, revision: current.revision } });
    }
    if (activeVersion) await api(owner, user, modelConfig + '/rollback', { method: 'POST', status: 201, data: {
      expectedActiveVersionId: activeVersion, targetVersionId: initialModels.activeVersionId, reason: 'Restore quota fixture model configuration',
    } });
    if (initialModels) {
      const { draft } = await json(owner, modelConfig);
      await json(owner, modelConfig + '/draft', { method: 'PUT', data: {
        revision: draft.revision, providers: initialModels.draft.providers.map(({ hasApiKey: _, ...provider }) => provider),
      } });
    }
  } finally {
    await browser.close();
  }
}
