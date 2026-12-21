import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login, setBuiltinFixtureKey } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user, mock } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const session = (width = 1310, hasTouch = false) => browser.newContext({
  viewport: { width, height: 850 }, hasTouch, ignoreHTTPSErrors: true,
});
const root = '/v1/admin/model-config';
const traces = '/v1/admin/conversation-traces';
const conversations = '/v1/conversations';

try {
  clearLoginLimits(target);
  const owner = await session(), operator = await session(), writer = await session(), phone = await session(375, true);
  const page = await writer.newPage(), mobile = await phone.newPage(), admin = await owner.newPage();
  await login(admin, target, 'owner', { entry: '/conversation-traces', destination: '/conversation-traces' });
  await login(await operator.newPage(), target, 'operator', { entry: '/models', destination: '/models' });
  await login(page, target, 'user');
  await login(mobile, target, 'user');
  const json = async (context, url, options) => (await api(context, user, url, options)).json();
  const baseline = await json(owner, root);
  let { draft, activeVersionId } = baseline;
  const clean = (items) => items.map(({ hasApiKey: _, ...item }) => item);
  const publish = async (providers) => {
    draft = await json(owner, root + '/draft', { method: 'PUT', data: { revision: draft.revision, providers: clean(providers) } });
    const version = await json(owner, root + '/publish', {
      method: 'POST', status: 201, data: { revision: draft.revision, expectedActiveVersionId: activeVersionId, reason: 'Agent execution fixture' },
    });
    activeVersionId = version.versionId;
  };
  const candidate = (id, priority) => ({ id, name: id, upstreamModel: 'execution-' + id, enabled: true, chatEnabled: false,
    ocrPriority: priority, intentPriority: priority });
  const chat = { id: 'execution', name: '执行验收', upstreamModel: 'deepseek-v4-pro', enabled: true, webTools: true };
  const config = (bad, good) => baseline.activeConfig.providers.map((provider) => ({
    ...provider, models: [...provider.models.map(({ intentPriority: _, ...model }) => model),
      ...(provider.id === 'mock-a' ? [chat, { ...chat, id: 'execution-fail', upstreamModel: 'execution-fail', contextWindow: 4096, outputReserve: 512 }, ...(bad ? [candidate('bad', 1)] : [])] : []),
      ...(provider.id === 'mock-b' && good ? [candidate('good', 2)] : [])],
  }));
  const pdf = await readFile(new URL('./fixtures/documents/scan.pdf', import.meta.url));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfQAAAABJRU5ErkJggg==', 'base64');
  const attach = async (name, mimeType, buffer) => {
    const response = await writer.request.post(user + '/v1/attachments/drafts', {
      headers: { Origin: user, 'Idempotency-Key': randomUUID() }, multipart: { file: { name, mimeType, buffer } },
    });
    assert.equal(response.status(), 201, await response.text());
    return (await response.json()).id;
  };
  const ask = (content, fields = {}, status = 202) => json(writer, conversations, {
    method: 'POST', status, headers: { 'Idempotency-Key': randomUUID() },
    data: { content, modelId: 'mock-a/execution', ...fields },
  });
  const detail = (context, id, status = 200) => json(context, conversations + '/' + id, { status });
  async function finish(turn, status = 'completed') {
    for (let i = 0; i < 160; i++) {
      const result = await detail(writer, turn.id);
      const answer = result.messages.find(({ id }) => id === turn.assistantMessageId);
      if (answer?.status === 'failed' || answer?.status === 'completed') {
        assert.equal(answer.status, status, JSON.stringify(answer.error));
        assert.equal(answer.steps.length, new Set(answer.steps.map(({ id }) => id)).size);
        return { answer, query: result.messages[0] };
      }
      await delay(150);
    }
    assert.fail('Turn did not finish');
  }
  const log = async () => (await fetch(mock + '/execution-calls', { headers: { Authorization: 'Bearer local-mock-key' } })).json();
  const setCatalogMode = async (mode) => {
    const response = await fetch(mock + '/catalog-fixture-mode', {
      method: 'PUT', headers: { Authorization: 'Bearer local-mock-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    assert.equal(response.status, 204);
  };
  try {
    await setCatalogMode('execution');
    await setBuiltinFixtureKey(owner, user);
    await publish(config(true, true));
    const options = page.getByRole('combobox', { name: '模型' });
    await page.getByRole('button', { name: '刷新模型目录' }).click();
    await options.selectOption('mock-a/execution');
    const mode = page.getByRole('combobox', { name: '本轮思考' });
    const strength = page.getByRole('combobox', { name: '推理强度' });
    const none = strength.locator('option[value="none"]');
    assert.equal(await none.count(), 1);
    await mode.selectOption('enabled');
    assert.equal(await none.count(), 0, 'Explicitly enabling thinking should hide the none effort');
    await strength.selectOption('max');
    await options.selectOption('mock-b/chat');
    assert.equal(await page.getByRole('combobox', { name: '本轮思考' }).count(), 0);
    await options.selectOption('mock-a/execution');
    assert.equal(await page.getByRole('combobox', { name: '本轮思考' }).inputValue(), 'default');
    assert.ok(!(await json(writer, '/v1/models')).models.some(({ id }) => /\/(?:bad|good)$/.test(id)));
    assert.equal((await ask('invalid effort', { thinkingMode: 'disabled', thinkingEffort: 'max' }, 422)).error.code, 'THINKING_UNAVAILABLE');
    const file = await attach('扫描件验收.pdf', 'application/pdf', pdf);
    const turn = await ask('读取扫描件 ' + randomUUID(), { attachmentIds: [file], thinkingMode: 'enabled', thinkingEffort: 'max' });
    await page.goto(user + '/?conversation=' + turn.id + '&attachment=' + file);
    const desktopProcess = page.locator('#message-' + turn.assistantMessageId + ' .turn-process');
    await desktopProcess.locator('.turn-timeline').waitFor();
    const liveReasoning = await desktopProcess.locator('.turn-stage-reasoning').textContent();
    await mobile.getByRole('button', { name: '会话列表' }).click();
    const conversation = (await detail(writer, turn.id)).conversation;
    await mobile.getByRole('button', { name: conversation.title, exact: true }).click();
    await mobile.getByRole('heading', { name: '文件性质' }).waitFor();
    await mobile.getByText('正在回答', { exact: true }).waitFor();
    await mobile.reload();
    await mobile.getByRole('button', { name: '会话列表' }).click();
    await mobile.getByRole('button', { name: conversation.title, exact: true }).click();
    const { answer, query } = await finish(turn);
    await desktopProcess.and(page.locator('[data-state="completed"]')).waitFor();
    assert.equal(await desktopProcess.evaluate((node) => node.open), false);
    assert.equal(query.attachments[0].name, '扫描件验收.pdf');
    assert.deepEqual(answer.steps.filter(({ kind }) => kind === 'intent').map(({ status }) => status), ['failed', 'completed']);
    const ocr = answer.steps.filter(({ kind }) => kind === 'ocr');
    assert.ok(ocr.length > 0 && ocr.every(({ status, providerId }) => status === 'completed' && providerId === 'builtin-deepseek'));
    assert.equal(answer.steps.filter(({ kind }) => kind === 'fallback').length, 1);
    const { summary: reasoning } = answer.steps.find(({ kind }) => kind === 'reasoning');
    assert.match(reasoning, /^已核对可用的附件信息。\n\n[A-Z]{702}。摘要结束。$/);
    assert.equal(liveReasoning, reasoning);
    assert.doesNotMatch(JSON.stringify(answer.steps), /mock-private-reasoning|local-mock-key/);
    assert.match(answer.content, /source=p1-1/);
    assert.equal(answer.contextBudget.cacheHitTokens, 320);
    assert.equal(answer.contextBudget.cacheMissTokens, 92);
    const cachePath = '/v1/admin/model-cache';
    await api(operator, user, cachePath, { status: 403 });
    let cache, request;
    for (let attempt = 0; attempt < 40 && !request; attempt++) {
      cache = await json(owner, cachePath + '?provider=mock-a&model=deepseek-v4-pro&purpose=answer');
      request = cache.items.find(({ cacheHitTokens }) => cacheHitTokens === 320);
      if (!request) await delay(100);
    }
    assert.ok(request, 'Asynchronous model usage did not reach the cache report');
    assert.equal(request.inputTokens, 412);
    assert.equal(request.cacheHitTokens, 320);
    assert.equal(request.cacheMissTokens, 92);
    assert.ok(request.firstTokenMs >= 0 && request.firstTokenMs <= request.durationMs);
    assert.ok(cache.summary.hitRate > 0);
    const intentCalls = (await json(owner, cachePath + '?purpose=intent')).items;
    assert.ok(intentCalls.some(({ provider, status, model }) => provider === 'mock-b' && status === 'completed' && model === 'execution-good'));
    // A structurally invalid intent is now rejected inside Runtime, before Go tries the next candidate.
    assert.ok(intentCalls.some(({ provider, status, model }) => provider === 'mock-a' && status === 'failed' && model === 'execution-bad'));
    const segment = await json(writer, conversations + '/' + turn.id + '/files/' + file + '/document/segments/p1-1');
    assert.equal(segment.segment.page, 1);
    assert.match(segment.segment.text, /Harbor OCR checkpoint/);
    const answerNode = mobile.locator('.assistant');
    await mobile.getByText('正在回答', { exact: true }).waitFor({ state: 'hidden' });
    await answerNode.getByRole('link', { name: 'OCR 来源 1', exact: true }).waitFor();
    assert.equal(await answerNode.locator('h2').count(), 2);
    assert.equal(await answerNode.locator('.answer-markdown strong').count(), 4);
    assert.equal(await answerNode.locator('.answer-markdown ul li').count(), 3);
    assert.equal(await answerNode.locator('table tbody tr').count(), 1);
    assert.equal(await answerNode.getByRole('link', { name: '无效协议' }).count(), 0);
    assert.equal(await answerNode.getByText('hidden-script').count(), 0);
    for (const sel of ['.markdown-scroll', 'pre']) {
      const scroller = answerNode.locator(sel);
      const bounds = await scroller.evaluate((el) => {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          right: el.getBoundingClientRect().right,
          viewport: innerWidth,
        };
      });
      assert.ok(bounds.scrollWidth > bounds.clientWidth && bounds.right <= bounds.viewport, sel + ' ' + JSON.stringify(bounds));
    }
    const upload = mobile.getByRole('list', { name: '本轮附件' }).getByRole('link', { name: '下载 扫描件验收.pdf', exact: true });
    assert.equal(await upload.count(), 1);
    const source = answerNode.getByRole('link', { name: '扫描件验收.pdf 第 1 页', exact: true });
    assert.equal(await source.getAttribute('href'), '/?conversation=' + turn.id + '&attachment=' + file + '&source=p1-1');
    const mobileProcess = answerNode.locator('.turn-process[data-state="completed"]');
    await mobileProcess.waitFor();
    assert.equal(await mobileProcess.evaluate((node) => node.open), false);
    const disclosure = mobileProcess.locator('summary');
    await disclosure.focus();
    await disclosure.press('Enter');
    assert.equal(await disclosure.evaluate((node) => node.parentElement.open), true);
    assert.equal(await disclosure.evaluate((node) => document.activeElement === node), true);
    const reasoningText = await mobileProcess.locator('.turn-stage-reasoning').textContent();
    assert.equal(reasoningText, reasoning);
    assert.ok(await mobileProcess.locator('.turn-stage-reasoning').evaluate((node) =>
      getComputedStyle(node).whiteSpace === 'pre-wrap' && node.scrollWidth <= node.clientWidth));
    await answerNode.getByText('本轮缓存命中 320 Token（77.67%）', { exact: true }).waitFor();
    assert.equal(await disclosure.evaluate((node) => getComputedStyle(node).outlineStyle), 'solid');
    assert.equal(await answerNode.locator('.turn-stage').filter({ hasText: 'OCR' }).getByText('已完成', { exact: true }).count(), 1);
    const desktopSnapshot = await detail(writer, turn.id);
    const phoneSnapshot = await detail(phone, turn.id);
    assert.deepEqual(phoneSnapshot.messages, desktopSnapshot.messages);
    for (const [surface, view] of [['mobile', mobile], ['desktop', page]]) {
      const usage = view.getByRole('button', { name: '上下文用量' });
      const chooser = view.getByRole('combobox', { name: '模型' });
      await chooser.selectOption('mock-a/execution');
      const panel = view.getByRole('region', { name: '上下文窗口' });
      const draft = view.locator('#conversation-message');
      await panel.waitFor({ state: 'hidden' });
      if (surface === 'desktop') {
        const composer = view.locator('.composer');
        const originalHeight = (await composer.boundingBox()).height;
        await usage.hover();
        await panel.waitFor();
        assert.equal((await composer.boundingBox()).height, originalHeight);
        await panel.hover();
        await panel.waitFor();
        await view.mouse.move(1, 1);
        await panel.waitFor({ state: 'hidden' });
        await view.getByRole('button', { name: '语音输入' }).focus();
        await view.keyboard.press('Tab');
        await panel.waitFor();
        await view.keyboard.press('Tab');
        assert.equal(await panel.evaluate((node) => document.activeElement === node), true);
        await view.keyboard.press('Escape');
        await panel.waitFor({ state: 'hidden' });
        assert.equal(await usage.evaluate((node) => document.activeElement === node), true);
        await usage.press('Enter');
      } else {
        await usage.tap();
        await panel.waitFor();
        await view.getByRole('banner').getByRole('heading', { level: 1 }).tap();
        await panel.waitFor({ state: 'hidden' });
        await usage.tap();
      }
      const fullWindow = answer.contextBudget.contextWindow;
      const used = 412 + 34;
      await panel.getByText('446 / ' + fullWindow.toLocaleString('zh-CN') + ' tokens', { exact: true }).waitFor();
      const usedPercent = '已用 ' + (used / fullWindow).toLocaleString('zh-CN', { style: 'percent', maximumFractionDigits: 2 });
      await panel.getByText(usedPercent, { exact: true }).waitFor();
      assert.equal(await usage.getAttribute('aria-expanded'), 'true');
      assert.equal(await usage.locator('.context-progress').count(), 1);
      assert.match(await panel.innerText(), /实际输入\s+412/);
      assert.match(await panel.innerText(), /实际输出\s+34/);
      assert.match(await panel.innerText(), /有效输入上限\s+6,144/);
      assert.match(await panel.innerText(), /附件/);
      assert.match(await panel.innerText(), /320 Token（77.67%）/);
      await draft.fill('Draft in English 加上一段中文');
      await usage.click();
      await panel.getByText('预计输入（含草稿）', { exact: true }).waitFor();
      await panel.getByText(usedPercent, { exact: true }).waitFor();
      await chooser.selectOption('mock-a/execution-fail');
      await usage.click();
      await panel.getByText('暂无实际用量', { exact: true }).waitFor();
      assert.equal(await usage.locator('.context-progress').count(), 0);
      assert.match(await panel.innerText(), /草稿文本（估算）\s+\d+/);
      assert.match(await panel.innerText(), /有效输入上限\s+3,584/);
      const bounds = await panel.boundingBox();
      const viewport = view.viewportSize();
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= viewport.width);
      assert.equal(await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const folder = process.env.EXECUTION_REVIEW_DIR;
      if (folder) {
        await chooser.selectOption('mock-a/execution');
        await draft.fill('');
        if (!await view.locator('.turn-process').evaluate((node) => node.open))
          await view.locator('.turn-process summary').click();
        await usage.click();
        await panel.waitFor();
        await mkdir(folder, { recursive: true });
        await view.screenshot({ path: join(folder, surface + '.png') });
      }
    }

    await admin.goto(user + '/admin/model-cache');
    await admin.getByRole('heading', { name: '模型监测', exact: true }).waitFor();
    await admin.getByRole('heading', { name: '请求概览' }).waitFor();
    await admin.getByRole('heading', { name: '按模型统计' }).waitFor();
    await admin.getByRole('button', { name: '缓存命中率', exact: true }).click();
    await admin.getByRole('region', { name: '每日缓存命中率' }).waitFor();
    await admin.getByLabel('供应商', { exact: true }).selectOption('mock-a');
    await admin.getByLabel('模型', { exact: true }).selectOption('deepseek-v4-pro');
    await admin.getByLabel('调用用途').selectOption('answer');
    await admin.getByRole('button', { name: '查询' }).click();
    const modelRows = admin.getByRole('region', { name: '按供应商和模型统计' }).getByRole('row');
    await modelRows.nth(1).waitFor();
    assert.match(await modelRows.nth(1).innerText(), /deepseek-v4-pro\s+mock-a/);
    assert.equal(await modelRows.count(), 2);
    await admin.getByRole('cell', { name: '320', exact: true }).first().waitFor();
    const reviewDir = process.env.EXECUTION_REVIEW_DIR;
    if (reviewDir) {
      await mkdir(reviewDir, { recursive: true });
      await admin.screenshot({ path: join(reviewDir, 'model-monitoring-desktop.png') });
      await admin.setViewportSize({ width: 375, height: 820 });
      assert.equal(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await admin.screenshot({ path: join(reviewDir, 'model-monitoring-mobile.png'), fullPage: true });
      await admin.setViewportSize({ width: 1310, height: 850 });
    }
    await admin.goto(user + '/admin/conversation-traces');
    await api(operator, user, traces, { status: 403 });
    await api(writer, user, traces, { status: 403 });
    await detail(owner, turn.id, 404);
    await json(owner, traces + '?conversationId=' + turn.id + '&status=completed').then(({ items }) => assert.equal(items[0].id, turn.turnId));
    const trace = await json(owner, traces + '/' + turn.turnId);
    assert.equal(trace.query, query.content);
    assert.equal(trace.answer, answer.content);
    assert.deepEqual(trace.steps.map(({ id, kind, status }) => ({ id, kind, status })),
      answer.steps.map(({ id, kind, status }) => ({ id, kind, status })));
    assert.ok(trace.steps.some(({ kind, summary }) => kind === 'harness' && summary));
    assert.ok(answer.steps.every((step) => !step.modelId && (step.kind === 'reasoning' || !step.summary)));
    await api(operator, user, traces + '/' + turn.turnId, { status: 403 });
    await json(owner, '/v1/admin/audit-events?action=conversation_trace.read&targetId=' + turn.turnId).then(({ items }) => assert.equal(items.length, 1));

    for (const [prompt, mode, tool, effort] of [
      ['web-search', 'enabled', 'web_search', 'max'],
      ['请读 https://example.com/read', 'disabled', 'web_fetch'],
    ]) {
      const web = await finish(await ask(prompt, { thinkingMode: mode, thinkingEffort: effort }));
      assert.match(web.answer.content, /联网回答/);
      assert.ok((await log()).some(({ latest, tools, hasWebSources, thinking, effort: sent }) =>
        latest === prompt && !tools && hasWebSources && thinking.type === mode && sent === effort));
      assert.equal(web.answer.steps.filter(({ kind }) => kind === tool).length, 1);
    }
    assert.ok((await log()).some(({ model, thinking, effort, tools }) =>
      model === 'deepseek-v4-pro' && !tools && thinking?.type === 'enabled' && effort === 'max'));
    assert.ok(!(await log()).some(({ image }) => image));

    await publish(config(false, true));
    const first = await finish(await ask('图片问答 首选成功', { attachmentIds: [await attach('图片.png', 'image/png', png)] }));
    assert.deepEqual(first.answer.steps.filter(({ kind }) => ['intent', 'ocr', 'fallback'].includes(kind))
      .map(({ kind, status }) => [kind, status]), [['intent', 'completed'], ['ocr', 'completed']]);

    const retryFile = await attach('重试图片.png', 'image/png', png);
    const retryPrompt = '读取图片后问答失败';
    const original = await ask(retryPrompt, { modelId: 'mock-a/execution-fail', attachmentIds: [retryFile] });
    const before = await finish(original, 'failed');
    assert.ok(before.answer.steps.some(({ kind, status }) => kind === 'ocr' && status === 'completed'));
    const retryPath = conversations + '/' + original.id + '/turns';
    const retryKey = randomUUID();
    const submitRetry = () => json(writer, retryPath, { method: 'POST', status: 202, headers: { 'Idempotency-Key': retryKey },
      data: { content: retryPrompt, modelId: 'mock-a/execution', attachmentIds: [retryFile], retryOf: original.turnId } });
    const retried = await submitRetry();
    assert.deepEqual(await submitRetry(), retried);
    const retryResult = await finish({ ...retried, id: original.id });
    assert.ok(retryResult.answer.steps.some(({ kind, summary }) => kind === 'retry' && summary === original.turnId));
    assert.ok(!retryResult.answer.steps.some(({ kind }) => kind === 'ocr'));
    const retryTrace = await json(owner, traces + '/' + retried.turnId);
    const originalTrace = await json(owner, traces + '/' + original.turnId);
    assert.equal(retryTrace.conversationId, original.id);
    assert.equal(retryTrace.number, 2);
    assert.equal(originalTrace.number, 1);
    await admin.goto(user + '/admin/conversation-traces?turn=' + retried.turnId);
    await admin.getByRole('combobox', { name: '事件类型' }).selectOption('user');
    const downloadButton = admin.getByRole('button', { name: '下载本轮轨迹（第 1 轮）' });
    const [download] = await Promise.all([admin.waitForEvent('download'), downloadButton.click()]);
    assert.equal(download.suggestedFilename(), 'conversation-trace-' + original.turnId + '.json');
    assert.deepEqual(JSON.parse(await readFile(await download.path(), 'utf8')), originalTrace);
    const tracePage = (cursor, direction = '') => traces + '?' + new URLSearchParams({
      conversationId: original.id, cursor, limit: '1', ...(direction ? { direction } : {}),
    });
    const olderTracePage = await json(owner, tracePage(retryTrace.cursor));
    assert.deepEqual(olderTracePage.items.map(({ id }) => id), [original.turnId]);
    const newerPath = tracePage(originalTrace.cursor, 'newer');
    const newerTracePage = await json(owner, newerPath);
    assert.deepEqual(newerTracePage.items.map(({ id }) => id), [retried.turnId]);
    assert.equal(newerTracePage.nextCursor, null);
    await api(operator, user, newerPath, { status: 403 });
    assert.match(retryResult.answer.content, /source=l1-1/);
    const retrySnapshot = await detail(writer, original.id);
    assert.ok(retrySnapshot.messages.find(({ id }) => id === retried.userMessageId).attachments.some(({ id }) => id === retryFile));

    await publish(config(true, false));
    await setBuiltinFixtureKey(owner, user, 'local-mock-key-builtin-next');
    const failed = await finish(await ask('图片问答 全部失败', { attachmentIds: [await attach('图片失败.png', 'image/png', png)] }));
    assert.deepEqual(failed.answer.steps.filter(({ kind }) => ['intent', 'ocr'].includes(kind))
      .map(({ kind, status }) => [kind, status]), [['intent', 'failed'], ['ocr', 'failed']]);

    await publish(config(false, false));
    const missing = await finish(await ask('图片问答 未配置', { attachmentIds: [await attach('图片未配置.png', 'image/png', png)] }));
    assert.ok(!missing.answer.steps.some(({ kind }) => kind === 'intent'));
    assert.equal(missing.answer.steps.find(({ kind }) => kind === 'ocr')?.errorCode, 'BUILTIN_TIMEOUT');
    await setBuiltinFixtureKey(owner, user);
    await api(writer, user, conversations + '/' + turn.id + '/files/' + file, { method: 'DELETE', status: 204 });
    assert.equal((await detail(writer, turn.id)).messages[0].attachments.length, 0);
    await api(writer, user, conversations + '/' + turn.id + '/files/' + file + '/document/segments/p1-1', { status: 404 });
    console.log('Passed desktop/mobile Markdown streaming, attachment visibility and deletion, OCR page citations, thinking parameters, auxiliary fallback, trace recovery and permissions.');
  } finally {
    await setCatalogMode('full');
    if (activeVersionId !== baseline.activeVersionId) {
      await json(owner, root + '/rollback', { method: 'POST', status: 201,
        data: { targetVersionId: baseline.activeVersionId, expectedActiveVersionId: activeVersionId, reason: 'Restore agent execution fixture' } });
    }
    await json(owner, root + '/draft', { method: 'PUT',
      data: { revision: draft.revision, providers: clean(baseline.draft.providers) } });
  }
} finally {
  await browser.close();
}
