import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login, setBuiltinFixtureKey } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const { user, mock } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const base = '/v1/conversations';

try {
  clearLoginLimits(target);
  const writer = await browser.newContext({ viewport: { width: 375, height: 720 }, ignoreHTTPSErrors: true });
  const outsider = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await writer.newPage();
  await login(page, target, 'user');
  await login(await outsider.newPage(), target, 'owner', { entry: '/models', destination: '/models' });
  await setBuiltinFixtureKey(outsider, user);

  const json = async (path, options) => (await api(writer, user, path, options)).json();
  const pathFor = (turn, source) => `${base}/${turn.id}/web-snapshots/${source.snapshotId}?turn=${turn.turnId}`;
  const snapshot = (turn, source) => json(pathFor(turn, source));
  const fetchCount = async (suffix) => {
    const response = await fetch(mock + '/builtin-fixture-calls', { headers: { Authorization: 'Bearer local-mock-key' } });
    return (await response.json()).filter(({ kind, input }) => kind === 'fetch' && input.url.endsWith('/snapshot/' + suffix)).length;
  };

  async function ask(content, conversation, verifyRetry = false) {
    const options = { method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() }, data: { content, modelId: 'mock-a/chat' } };
    const path = conversation ? base + '/' + conversation + '/turns' : base;
    const turn = { id: conversation, ...await json(path, options) };
    if (verifyRetry) assert.equal((await json(path, options)).turnId, turn.turnId);
    for (let i = 0; i < 200; i++) {
      const detail = await json(base + '/' + turn.id);
      const answer = detail.messages.find(({ id }) => id === turn.assistantMessageId);
      if (answer?.status === 'failed' || answer?.status === 'completed') {
        assert.equal(answer.status, 'completed', JSON.stringify(answer.error));
        return { ...turn, answer };
      }
      await delay(150);
    }
    assert.fail('Turn did not finish: ' + content);
  }

  const beforePaper = await fetchCount('paper');
  const paper = await ask('snapshot paper open', undefined, true);
  const stepSources = (turn, kind) => turn.answer.steps.filter((step) => step.kind === kind)
    .flatMap(({ activity }) => activity?.sources ?? []);
  const [summary] = stepSources(paper, 'web_search');
  const [body] = stepSources(paper, 'web_fetch');
  assert.equal(summary.url, body.url);
  assert.notEqual(summary.snapshotId, body.snapshotId);
  assert.equal(paper.answer.web.sources.length, 1);
  assert.equal(paper.answer.web.sources[0].snapshotId, body.snapshotId);
  assert.equal((await snapshot(paper, body)).submittedInFull, true);
  assert.match((await snapshot(paper, summary)).text, /Saved search summary/);
  assert.equal((await snapshot(paper, summary)).submittedInFull, undefined);
  assert.equal(await fetchCount('paper'), beforePaper + 1);
  await api(outsider, user, pathFor(paper, body), { status: 404 });
  await api(writer, user, pathFor({ ...paper, id: randomUUID() }, body), { status: 404 });

  async function reopen(turn) {
    const title = '快照验收 ' + turn.id.slice(0, 8);
    await json(base + '/' + turn.id, { method: 'PATCH', data: { title } });
    await page.reload();
    await page.getByRole('button', { name: '会话列表', exact: true }).click();
    await page.getByRole('button', { name: title, exact: true }).click();
  }
  const answer = page.locator('#message-' + paper.assistantMessageId);
  let downloads = 0;
  page.on('request', (request) => { if (request.url().includes('/web-snapshots/')) downloads++; });
  await reopen(paper);
  const citation = answer.locator('.answer-markdown').getByRole('button', { name: '页面正文' });
  await citation.waitFor();
  assert.equal(downloads, 0);

  await page.bringToFront();
  await citation.focus();
  await citation.press('Enter');
  const preview = page.getByRole('dialog', { name: 'Snapshot paper' });
  await preview.getByText('本轮回答采用了整份快照').waitFor();
  assert.equal(downloads, 1);
  assert.equal(await preview.getByRole('link', { name: '打开原网页' }).getAttribute('href'), body.url);
  assert.equal(await preview.getByRole('button', { name: '关闭网页资料' }).evaluate((node) => document.activeElement === node), true);
  assert.equal(await preview.getByRole('link', { name: 'unsafe' }).count(), 0);
  assert.equal(await preview.locator('img,script').count(), 0);
  assert.equal(await preview.getByText('page-script').count(), 0);
  const reader = preview.getByRole('region');
  const box = await preview.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 375 && box.y >= 0 && box.y + box.height <= 720);
  assert.equal(await reader.evaluate((node) => node.scrollHeight > node.clientHeight && node.scrollWidth <= node.clientWidth), true);
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    assert.equal(await preview.evaluate((node) => node.contains(document.activeElement) || document.activeElement === document.body), true);
  }
  if (process.env.SNAPSHOT_REVIEW_DIR) {
    await mkdir(process.env.SNAPSHOT_REVIEW_DIR, { recursive: true });
    await page.screenshot({ path: join(process.env.SNAPSHOT_REVIEW_DIR, 'web-snapshot-mobile.png') });
  }
  await page.keyboard.press('Escape');
  await preview.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.classList.contains('web-source-trigger'));
  assert.equal(await citation.evaluate((node) => document.activeElement === node), true);
  await answer.locator('.turn-process summary').press('Enter');
  await answer.locator('.turn-stage').filter({ hasText: '搜索网页' }).getByRole('button', { name: 'Snapshot paper' }).click();
  await preview.getByText('Saved search summary about the paper').waitFor();
  await preview.getByText('搜索摘要', { exact: true }).waitFor();
  await preview.getByRole('button', { name: '关闭网页资料' }).click();

  const facts = ['six ports', 'HarborBench-42', '18,400', '2022 through 2024', '17 percent', 'northern winter storms'];
  const full = await ask('snapshot paper summary', paper.id);
  const fact = await ask('snapshot paper fact', paper.id);
  assert.ok(facts.every((expected) => full.answer.content.includes(expected)));
  assert.match(fact.answer.content, /HarborBench-42，18,400/);
  assert.equal(fact.answer.web.sources[0].snapshotId, body.snapshotId);
  const excerpts = await snapshot(fact, body);
  assert.ok(excerpts.submittedExcerpts.some((text) => text.includes('HarborBench-42')));
  assert.ok(excerpts.submittedExcerpts.every((text) => excerpts.text.includes(text)));
  assert.equal(fact.answer.contextBudget.webTokens, 0, 'Historical snapshot already contains the requested excerpt');
  assert.ok(fact.answer.contextBudget.historyTokens >= paper.answer.contextBudget.webTokens);
  assert.equal(await fetchCount('paper'), beforePaper + 1);

  const notice = await ask('snapshot notice open', paper.id);
  const [old] = notice.answer.web.sources;
  const noticeFact = await ask('snapshot notice fact', paper.id);
  const noticeFacts = ['pier nine', '12 December', 'crew permits', 'harbor office'];
  assert.ok(noticeFacts.every((expected) => notice.answer.content.includes(expected)));
  assert.match(noticeFact.answer.content, /12 December/);
  assert.equal(noticeFact.answer.web.sources[0].snapshotId, old.snapshotId);
  assert.equal(noticeFact.answer.contextBudget.webTokens, 0);
  console.log('Notice full / focused input tokens:', notice.answer.contextBudget.inputTokensEstimate,
    noticeFact.answer.contextBudget.inputTokensEstimate, 'web tokens:', notice.answer.contextBudget.webTokens, noticeFact.answer.contextBudget.webTokens);
  const delayedBefore = await fetchCount('delayed');
  const delayed = await ask('snapshot delayed open', paper.id);
  assert.ok(delayed.answer.steps.some(({ errorCode }) => errorCode === 'BUILTIN_TIMEOUT'));
  const [fallback] = delayed.answer.web.sources;
  assert.equal(fallback.kind, 'search_summary');
  assert.match(delayed.answer.content, /数据集无法核实.*搜索摘要/s);
  assert.equal(await fetchCount('delayed'), delayedBefore + 2);
  const failedRefresh = await ask('snapshot delayed refresh', paper.id);
  assert.match(failedRefresh.answer.content, /最新版本未核实/);
  assert.equal(failedRefresh.answer.web.sources[0].snapshotId, fallback.snapshotId);
  const ambiguous = await ask('snapshot ambiguous', paper.id);
  assert.match(ambiguous.answer.content, /你指哪一篇资料/);
  assert.ok(!ambiguous.answer.steps.some(({ kind }) => kind === 'web_fetch' || kind === 'web_search'));

  try {
    await setBuiltinFixtureKey(outsider, user, 'local-mock-key-builtin-next');
    const supplement = await ask('snapshot delayed supplement', paper.id);
    assert.match(supplement.answer.content, /CoastalSet-9/);
    assert.equal(supplement.answer.web.sources[0].kind, 'page_body');
    assert.equal(await fetchCount('delayed'), delayedBefore + 5);
    const refreshed = await ask('snapshot notice refresh', paper.id);
    const [earlier, latest] = refreshed.answer.web.sources;
    assert.equal(earlier.snapshotId, old.snapshotId);
    assert.notEqual(earlier.snapshotId, latest.snapshotId);
    assert.match(refreshed.answer.content, /12 December/);
    assert.match(refreshed.answer.content, /19 December/);
    assert.ok(refreshed.answer.content.includes(earlier.fetchedAt) && refreshed.answer.content.includes(latest.fetchedAt));
    assert.match((await snapshot(notice, old)).text, /12 December/);
    assert.match((await snapshot(refreshed, latest)).text, /19 December/);
    console.log('Paper full / focused input tokens:', full.answer.contextBudget.inputTokensEstimate, fact.answer.contextBudget.inputTokensEstimate,
      'web tokens:', full.answer.contextBudget.webTokens, fact.answer.contextBudget.webTokens);
  } finally {
    await setBuiltinFixtureKey(outsider, user);
  }

  // Simulate a turn written before source versions existed.
  const legacy = await ask('snapshot paper open');
  const legacyAnswer = page.locator('#message-' + legacy.assistantMessageId);
  await page.route((url) => url.pathname === '/v1/conversations/' + legacy.id, async (route) => {
    const response = await route.fetch();
    const detail = await response.json();
    const answer = detail.messages.find(({ id }) => id === legacy.assistantMessageId);
    for (const source of [...answer.web.sources, ...answer.steps.flatMap(({ activity }) => activity?.sources ?? [])]) delete source.snapshotId;
    answer.content = '[旧引用](https://example.com/snapshot/paper)';
    await route.fulfill({ response, json: detail });
  });
  await reopen(legacy);
  await legacyAnswer.getByRole('link', { name: '旧引用' }).waitFor();
  await legacyAnswer.locator('.turn-process summary').press('Enter');
  await legacyAnswer.locator('.turn-stage').filter({ hasText: '采用网页资料' }).getByRole('link', { name: 'Snapshot paper' }).waitFor();
  console.log('Passed snapshot browser flow, versioned citations, permission checks, timeouts, supplementation, ambiguity and legacy links.');
} finally {
  await browser.close();
}
