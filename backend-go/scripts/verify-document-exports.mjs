import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { api, builtinFixtureKey, builtinPath, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, pgBin } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const root = '/v1/conversations';
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = () => browser.newContext({ ignoreHTTPSErrors: true });
const expected = { markdown: /^# 中文经营简报/u, docx: /^PK\x03\x04/, pdf: /^%PDF-/, xlsx: /^PK\x03\x04/ };
const sql = (command) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-Atc', command], { encoding: 'utf8' }).trim();

try {
  clearLoginLimits(target);
  const context = await device();
  const outsider = await device();
  const page = await context.newPage();
  await login(page, target, 'user');
  await login(await outsider.newPage(), target, 'operator', { entry: '/accounts', destination: '/accounts' });
  const { exportFormats } = await (await api(context, user, root)).json();
  assert.ok(exportFormats.includes('markdown'));
  const composer = page.getByRole('textbox', { name: '消息' });
  await composer.fill('export-fixture markdown ' + randomUUID());
  const first = page.waitForResponse((res) => new URL(res.url()).pathname === root && res.request().method() === 'POST');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const { id, assistantMessageId, turnId } = await (await first).json();
  const base = root + '/' + id;
  const assistant = (messageId) => page.locator('#message-' + messageId);
  const getDetail = async () => (await api(context, user, base)).json();
  async function verifyArtifact(messageId, expectedFormat, expectedName, contentPattern = expected[expectedFormat]) {
    const card = assistant(messageId).getByRole('list', { name: '生成的文件' });
    await card.waitFor({ timeout: 45000 });
    const link = card.getByRole('link');
    const href = await link.getAttribute('href');
    assert.ok(href.startsWith(base + '/files/'));
    const response = await api(context, user, href);
    assert.match(response.headers()['content-disposition'], /^attachment/);
    assert.match((await response.body()).toString(expectedFormat === 'markdown' ? 'utf8' : 'latin1'), contentPattern);
    const message = (await getDetail()).messages.find(({ id }) => id === messageId);
    assert.equal(message.export.status, 'completed');
    assert.doesNotMatch(message.content, /我不能直接生成可下载的文件/u);
    assert.deepEqual(message.artifacts.map(({ format, id }) => [format, id]), [[expectedFormat, href.split('/').at(-1)]]);
    const { files } = await (await api(context, user, base + '/files')).json();
    assert.equal(files.find(({ id }) => href.endsWith('/' + id))?.messageId, messageId);
    if (expectedName) {
      assert.equal(await link.getAttribute('download'), expectedName);
      assert.equal(message.artifacts[0].name, expectedName);
      assert.equal(files.find(({ id }) => href.endsWith('/' + id))?.name, expectedName);
      assert.ok(response.headers()['content-disposition'].includes(encodeURIComponent(expectedName)));
    }
    if (expectedFormat !== 'markdown') {
      await card.getByRole('button', { name: new RegExp('^' + message.artifacts[0].name.replace('.', '\\.') + ' ') }).click();
      const reader = page.getByRole('region', { name: message.artifacts[0].name, exact: true });
      await reader.getByRole(expectedFormat === 'xlsx' ? 'table' : 'group', {
        name: expectedFormat === 'xlsx' ? undefined : '阅读工具',
      }).waitFor();
      assert.equal(await reader.getByRole('link', { name: '下载原件' }).getAttribute('download'), message.artifacts[0].name);
      await reader.getByRole('button', { name: '关闭预览' }).click();
      await reader.waitFor({ state: 'hidden' });
    }
    return href;
  }
  const firstHref = await verifyArtifact(assistantMessageId, 'markdown', '中文经营简报.md');
  await api(outsider, user, firstHref, { status: 404 });
  const reload = await context.newPage();
  await reload.goto(user);
  const title = (await getDetail()).conversation.title;
  await reload.getByRole('navigation', { name: '云端对话' }).getByRole('button', { name: title, exact: true }).click();
  await reload.locator('#message-' + assistantMessageId).getByRole('link', { name: /\.md/ }).waitFor();
  for (const format of exportFormats.filter((format) => format !== 'markdown')) {
    const response = await api(context, user, base + '/turns', {
      method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
      data: { modelId: 'mock-a/chat', content: 'export-fixture ' + format + ' ' + randomUUID(), export: { format } },
    });
    await verifyArtifact((await response.json()).assistantMessageId, format, '中文经营简报.' + format);
  }
  if (exportFormats.includes('xlsx')) {
    const csv = '订单号,金额\n' + Array.from({ length: 36 }, (_, i) => String(i + 1).padStart(4, '0') + ',42\n').join('');
    const source = await context.request.post(user + '/v1/attachments/drafts', {
      headers: { Origin: user, 'Idempotency-Key': randomUUID() },
      multipart: { file: { name: '订单.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) } },
    });
    assert.equal(source.status(), 201, await source.text());
    const { id: sourceId } = await source.json();
    const headers = { 'Idempotency-Key': randomUUID() };
    const data = { modelId: 'mock-a/chat', content: '把订单 CSV 的前 35 行导出为 Excel', attachmentIds: [sourceId],
      export: { format: 'xlsx', table: { attachment: 1, firstRow: 1, lastRow: 35, firstColumn: 1, lastColumn: 2 } } };
    const request = await (await api(context, user, base + '/turns', { method: 'POST', status: 202, headers, data })).json();
    await verifyArtifact(request.assistantMessageId, 'xlsx', '订单.xlsx');
    const replay = await (await api(context, user, base + '/turns', { method: 'POST', status: 202, headers, data })).json();
    assert.deepEqual(replay, request);
    await api(context, user, base + '/turns', { method: 'POST', status: 409, headers,
      data: { ...data, export: { ...data.export, table: { ...data.export.table, lastRow: 36 } } } });
  }
  await api(context, user, base + '/turns', {
    method: 'POST', status: 422, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: 'cross-conversation or missing source', export: { format: 'markdown', sourceMessageId: randomUUID() } },
  });
  const exportPost = page.waitForResponse((res) => new URL(res.url()).pathname === base + '/turns' && res.request().method() === 'POST');
  await assistant(assistantMessageId).getByRole('combobox', { name: '导出此回复' }).selectOption('markdown');
  const historical = (await (await exportPost).json()).assistantMessageId;
  const historicalHref = await verifyArtifact(historical, 'markdown', '中文经营简报.md');
  const original = await api(context, user, firstHref);
  const exported = await api(context, user, historicalHref);
  assert.deepEqual(await original.body(), await exported.body());
  await api(context, user, firstHref, { method: 'DELETE', status: 204 });
  await assistant(assistantMessageId).getByRole('list', { name: '生成的文件' }).waitFor({ state: 'hidden' });
  await api(context, user, firstHref, { status: 404 });
  assert.ok(turnId);
  assert.equal(await page.getByRole('combobox', { name: '输出文件格式', exact: true }).count(), 0);
  const waitForTurn = () => page.waitForResponse((res) =>
    new URL(res.url()).pathname === base + '/turns' && res.request().method() === 'POST');
  async function send(text) {
    await composer.fill(text);
    const post = waitForTurn();
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const response = await post;
    assert.equal(response.status(), 202, await response.text());
    return response;
  }
  const deltaCount = (id) => Number(sql(`SELECT count(*) FROM conversation_account_events
    WHERE event_type='message.delta' AND payload->>'turnId'='${id}'`));
  const delivered = async (turn, format) => {
    const href = await verifyArtifact(turn.assistantMessageId, format);
    const message = (await getDetail()).messages.find(({ id }) => id === turn.assistantMessageId);
    assert.ok(message.content.length > 0 && message.content.length <= 240, message.content);
    assert.equal(message.clarification, undefined);
    assert.equal(deltaCount(turn.turnId), 0);
    return { href, message };
  };
  if (exportFormats.includes('pdf')) {
    const owner = await device();
    await login(await owner.newPage(), target, 'owner', { entry: '/builtin-tools', destination: '/builtin-tools' });
    await api(owner, user, builtinPath + '/credential', { method: 'PUT', data: { apiKey: builtinFixtureKey } });
    const research = await (await send('搜索一下人工智能最新进展，整理成 PDF 文档')).json();
    const { message } = await delivered(research, 'pdf');
    assert.equal(message.skill.id, 'research-brief');
    assert.ok(message.steps.some(({ kind }) => kind === 'web_search'));
    assert.equal(message.content, '简报汇总了茶叶销量，包含商品和销量明细表。');

    const revision = await (await send('给上一版报告补一节风险分析，再更新一下。')).json();
    const { href } = await delivered(revision, 'pdf');
    const revisedText = execFileSync('pdftotext', ['-', '-'], {
      input: await (await api(context, user, href)).body(), encoding: 'utf8',
    });
    assert.match(revisedText, /茶叶/u);
    assert.match(revisedText, /风险分析/u);

    const chat = await (await send('列出三条方案建议。')).json();
    await assistant(chat.assistantMessageId).locator('.turn-overview[data-status="completed"]').waitFor();
    const plain = (await getDetail()).messages.find(({ id }) => id === chat.assistantMessageId);
    assert.ok(!plain.artifacts?.length);
    assert.ok(deltaCount(chat.turnId) > 0);
    const copy = await (await send('把上一条方案导出成 PDF。')).json();
    const result = await delivered(copy, 'pdf');
    assert.ok(!result.message.steps.some(({ kind }) => kind === 'model'));
  }
  const dialog = page.getByRole('dialog', { name: '补充信息' });
  const formatQuestion = dialog.getByRole('group', { name: '你希望生成哪种文件格式？' });
  const novelFormat = exportFormats.includes('pdf') ? 'pdf' : 'markdown';
  const novelQuestion = await (await send('生成 10000 字的小说')).json();
  await formatQuestion.getByRole('radio', { name: novelFormat === 'pdf' ? 'PDF' : 'Markdown', exact: true }).check();
  const novelPost = waitForTurn();
  await dialog.getByRole('button', { name: '提交回答' }).click();
  const novelResponse = await novelPost;
  assert.equal(novelResponse.request().postDataJSON().clarificationReply.turnId, novelQuestion.turnId);
  const novel = await novelResponse.json();
  const novelHref = await verifyArtifact(novel.assistantMessageId, novelFormat, '旧车站.' + (novelFormat === 'pdf' ? 'pdf' : 'md'),
    novelFormat === 'pdf' ? expected.pdf : /^# 旧车站/u);
  const novelBytes = await (await api(context, user, novelHref)).body();
  const novelText = novelFormat === 'pdf'
    ? execFileSync('pdftotext', ['-', '-'], { input: novelBytes, encoding: 'utf8' }) : novelBytes.toString('utf8');
  assert.ok(novelText.replace(/\s/g, '').length >= 10000);
  assert.match(novelText.trim(), /天亮后，她终于等到了第一班列车。$/u);
  const novelDescription = '《旧车站》从一张写错日期的车票讲起。一名旅人在空荡的车站等待天亮，试图弄清这张车票会把她带往何处。';
  assert.doesNotMatch(novelText, /File description|试图弄清这张车票会把她带往何处/u);
  await assistant(novel.assistantMessageId).getByText(novelDescription, { exact: true }).waitFor();
  assert.equal((await getDetail()).messages.find(({ id }) => id === novel.assistantMessageId)?.content, novelDescription);
  assert.equal(sql(`SELECT count(*) FROM conversation_account_events
    WHERE event_type='message.delta' AND payload->>'turnId'='${novel.turnId}'`), '0');

  const commandWithoutFormat = await send('/skills 文档生成 写一份经营简报');
  assert.equal(commandWithoutFormat.request().postDataJSON().skillId, 'generate-file');
  assert.equal(commandWithoutFormat.request().postDataJSON().export, undefined);
  const pendingFormat = await commandWithoutFormat.json();
  await formatQuestion.getByRole('radio', { name: 'Markdown', exact: true }).check();
  assert.deepEqual((await getDetail()).messages.find(({ id }) => id === pendingFormat.assistantMessageId)
    .clarification.questions[0].options.map(({ id }) => id), exportFormats);
  const answerPost = waitForTurn();
  await dialog.getByRole('button', { name: '提交回答' }).click();
  const answerResponse = await answerPost;
  assert.equal(answerResponse.request().postDataJSON().clarificationReply.turnId, pendingFormat.turnId);
  const answered = await answerResponse.json();
  await verifyArtifact(answered.assistantMessageId, 'markdown', '中文经营简报.md');
  assert.equal((await getDetail()).messages.find(({ id }) => id === answered.assistantMessageId)?.content,
    '简报汇总了茶叶销量，包含商品和销量明细表。');

  const noDescription = await (await api(context, user, base + '/turns', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: 'export without description', export: { format: 'markdown' } },
  })).json();
  await verifyArtifact(noDescription.assistantMessageId, 'markdown', '中文经营简报.md');
  await assistant(noDescription.assistantMessageId).getByText('文档已生成，可下载查看。', { exact: true }).waitFor();

  const requestWithoutFormat = await (await send('请生成一份可下载的经营简报')).json();
  await formatQuestion.waitFor();
  await dialog.getByRole('button', { name: '在聊天中回答' }).click();
  const textAnswer = await send('请用 Markdown');
  assert.equal(textAnswer.request().postDataJSON().clarificationReply.turnId, requestWithoutFormat.turnId);
  await verifyArtifact((await textAnswer.json()).assistantMessageId, 'markdown', '中文经营简报.md');
  await composer.fill('/skills 文档生成 export-fixture markdown 文件名用「经营小结」');
  const commandPost = page.waitForResponse((res) => new URL(res.url()).pathname === base + '/turns' && res.request().method() === 'POST');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const commandResponse = await commandPost;
  assert.equal(commandResponse.request().postDataJSON().skillId, 'generate-file');
  const commandResult = await commandResponse.json();
  await verifyArtifact(commandResult.assistantMessageId, 'markdown', '经营小结.md');
  assert.equal((await getDetail()).messages.find(({ id }) => id === commandResult.userMessageId)?.content,
    '/skills 文档生成 export-fixture markdown 文件名用「经营小结」');
  async function uploadSource() {
    const uploaded = await context.request.post(user + '/v1/attachments/drafts', {
      headers: { Origin: user, 'Idempotency-Key': randomUUID() },
      multipart: { file: { name: '导出来源.txt', mimeType: 'text/plain', buffer: Buffer.from('附件来源一。') } },
    });
    assert.equal(uploaded.status(), 201, await uploaded.text());
    return (await uploaded.json()).id;
  }
  const combined = await (await api(context, user, base + '/turns', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: '/skills 文档总结 export-fixture markdown 文件名用「经营总结」', attachmentIds: [await uploadSource()] },
  })).json();
  await verifyArtifact(combined.assistantMessageId, 'markdown', '经营总结.md');
  assert.equal((await getDetail()).messages.find(({ id }) => id === combined.assistantMessageId)?.skill?.id, 'document-summary');
  const missing = await (await api(context, user, base + '/turns', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: '/skills 资料对比 export-fixture markdown', attachmentIds: [await uploadSource()] },
  })).json();
  await assistant(missing.assistantMessageId).locator('.turn-overview[data-status="completed"]').waitFor();
  const clarification = (await getDetail()).messages.find(({ id }) => id === missing.assistantMessageId);
  assert.equal(clarification.skill?.status, 'needs_input');
  assert.equal(clarification.export?.status, 'needs_input');
  assert.ok(!clarification.artifacts?.length);
  const invalid = await (await api(context, user, base + '/turns', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: '/skills 文档总结 export-fixture markdown export-invalid-content', attachmentIds: [await uploadSource()] },
  })).json();
  await assistant(invalid.assistantMessageId).getByText('保留这段已完成的正文').waitFor();
  const retryButton = assistant(invalid.assistantMessageId).getByRole('button', { name: '重试导出' });
  const retryPost = page.waitForResponse((res) => new URL(res.url()).pathname === base + '/turns' && res.request().method() === 'POST');
  await retryButton.click();
  const retried = (await (await retryPost).json()).assistantMessageId;
  await assistant(retried).locator('.turn-overview[data-status="failed"]').waitFor();
  const retriedMessage = (await getDetail()).messages.find(({ id }) => id === retried);
  assert.equal(retriedMessage.steps?.some(({ kind }) => kind === 'model') ?? false, false);
  assert.equal(retriedMessage.error?.code, 'EXPORT_INVALID_CONTENT');
  const invalidFile = await (await send('/skills 文档生成 export-fixture markdown export-invalid-content')).json();
  await assistant(invalidFile.assistantMessageId).getByRole('button', { name: '重试导出' }).waitFor();
  const invalidMessage = (await getDetail()).messages.find(({ id }) => id === invalidFile.assistantMessageId);
  assert.equal(invalidMessage.content, '文档正文已生成。');
  assert.equal(invalidMessage.export?.error?.code, 'EXPORT_INVALID_CONTENT');
  assert.ok(!invalidMessage.artifacts?.length);
  const invalidRetry = waitForTurn();
  await assistant(invalidFile.assistantMessageId).getByRole('button', { name: '重试导出' }).click();
  const fileRetry = await (await invalidRetry).json();
  await assistant(fileRetry.assistantMessageId).locator('.turn-overview[data-status="failed"]').waitFor();
  const fileRetryMessage = (await getDetail()).messages.find(({ id }) => id === fileRetry.assistantMessageId);
  assert.equal(fileRetryMessage.error?.code, 'EXPORT_INVALID_CONTENT');
  assert.equal(fileRetryMessage.steps?.some(({ kind }) => kind === 'model') ?? false, false);
  if (exportFormats.includes('xlsx')) {
    const draft = await (await api(context, user, base + '/turns', {
      method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
      data: { modelId: 'mock-a/chat', content: '/skills 创建技能 技能名称：周报整理 ' + randomUUID().slice(0, 8) },
    })).json();
    await assistant(draft.assistantMessageId).getByRole('region', { name: '技能草稿' }).waitFor();
    const { id: personalSkill } = await (await api(context, user, '/v1/skill-drafts/' + draft.turnId + '/save', {
      method: 'POST', status: 200,
    })).json();
    const composed = await (await api(context, user, base + '/turns', {
      method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
      data: { modelId: 'mock-a/chat', content: '/skills ' + personalSkill + ' 整理这周的数据', export: { format: 'xlsx' } },
    })).json();
    await verifyArtifact(composed.assistantMessageId, 'xlsx', '中文经营简报.xlsx');
    const answer = (await getDetail()).messages.find(({ id }) => id === composed.assistantMessageId);
    assert.equal(answer.skill?.id, personalSkill);
    assert.equal(answer.content, '简报汇总了茶叶销量，包含商品和销量明细表。');
    assert.equal(deltaCount(composed.turnId), 0);

    const editable = await (await api(context, user, base + '/turns', {
      method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
      data: { modelId: 'mock-a/chat', content: '把附件里的报价单整理成一份可编辑的表格', attachmentIds: [await uploadSource()] },
    })).json();
    const { message } = await delivered(editable, 'xlsx');
    assert.equal(message.content, '简报汇总了茶叶销量，包含商品和销量明细表。');
  }
  const attachmentId = await uploadSource();
  const ordinary = await api(context, user, base + '/turns', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: '读取这份附件并回答。', attachmentIds: [attachmentId] },
  });
  const ordinaryMessage = (await ordinary.json()).assistantMessageId;
  await assistant(ordinaryMessage).locator('.turn-overview[data-status="completed"]').waitFor();
  await api(context, user, base + '/files/' + attachmentId, { method: 'DELETE', status: 204 });
  await api(context, user, base + '/turns', {
    method: 'POST', status: 422, headers: { 'Idempotency-Key': randomUUID() },
    data: { modelId: 'mock-a/chat', content: '导出已失去来源的回复', export: { format: 'markdown', sourceMessageId: ordinaryMessage } },
  });
  console.log('Document export creation, formats, message delivery, history, authenticated download, historical export and deletion passed.');
} finally {
  await browser.close();
}
