import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, localPassword, pgBin } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const device = (options = {}) => browser.newContext({
  viewport: { width: 1280, height: 840 }, ignoreHTTPSErrors: true,
  permissions: ['clipboard-read', 'clipboard-write'], ...options,
});
const tag = randomUUID().slice(0, 8);
const otherId = 'search-other-' + tag;
const otherUsername = `search-other-${tag}@example.test`;
const searchPath = /\/v1\/conversations\/search\?/;
const sql = (text) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-Atc', text], { encoding: 'utf8' }).trim();
const quote = (value) => "'" + String(value).replace(/'/g, "''") + "'";
const stamp = (offsetMs) => new Date(Date.now() - 86_400_000 + offsetMs).toISOString();
const statements = [];
const conversations = {};
const insertConversation = (key, account, title, { archived = false, offset = 0 } = {}) => {
  const id = randomUUID();
  conversations[key] = { id, title };
  statements.push(`INSERT INTO conversations (id,account_id,title,archived,pinned,updated_at)
    VALUES (${quote(id)},${quote(account)},${quote(title)},${archived},false,${quote(stamp(offset))}::timestamptz)`);
  return id;
};
const insertTurn = (conversationId, index, question, answer, offset = 0) => {
  const turnID = randomUUID(), userID = randomUUID(), assistantID = randomUUID();
  const at = stamp(offset + index * 1000);
  statements.push(`INSERT INTO conversation_turns
    (id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status,queued_at)
    VALUES (${quote(turnID)},${quote(conversationId)},${quote('search-' + turnID)},${quote(userID)},${quote(assistantID)},
      'mock-a/chat',${quote('req-' + turnID)},'completed',${quote(at)}::timestamptz)`);
  statements.push(`INSERT INTO conversation_messages (id,conversation_id,turn_id,role,content)
    VALUES (${quote(userID)},${quote(conversationId)},${quote(turnID)},'user',${quote(question)}),
      (${quote(assistantID)},${quote(conversationId)},${quote(turnID)},'assistant',${quote(answer)})`);
  return { turnID, userID, assistantID };
};

// The long conversation has 46 messages. The target answer is in the first
// turn, outside the latest 40-message window loaded by a normal open.
const longTitle = `旧案长对话 ${tag}`;
const oldAnswerText = `旧回答专属暗号${tag}：青岚计划第三阶段验收已经通过，后续按此清单推进。`;
const longId = insertConversation('long', 'local-user', longTitle);
let oldTarget;
for (let index = 0; index < 22; index++) {
  const answer = index === 0 ? oldAnswerText : `普通回复 ${index} ${tag}`;
  const turn = insertTurn(longId, index, `历史问题 ${index} ${tag}`, answer, 20_000);
  if (index === 0) oldTarget = turn;
}

const recallSourceURL = '/?conversation=' + longId + '&message=' + oldTarget.assistantID;
insertTurn(longId, 22, '回读第一轮助手回答', '回读记录 · [历史助手消息](' + recallSourceURL + ')', 20_000);

const titleTerm = `标题命中专用词${tag}`;
const titleTitle = `${titleTerm} 会话`;
const titleId = insertConversation('title', 'local-user', titleTitle);
insertTurn(titleId, 0, '普通提问', '普通回答', 40_000);

const archivedTitle = `Archived Budget Report ${tag} 2026`;
const archivedTerm = `annual forecast ${tag} 98765`;
const archivedId = insertConversation('archived', 'local-user', archivedTitle, { archived: true, offset: 45_000 });
const archivedTarget = insertTurn(archivedId, 0, 'Please explain the annual forecast',
  `Archived body marker COBALT-${tag} with annual forecast ${tag} 98765.`, 45_000);

const twinTitle = `双子命中会话 ${tag}`;
const twinTerm = `双生暗号${tag}`;
const twinId = insertConversation('twin', 'local-user', twinTitle, { offset: 50_000 });
const twinFirst = insertTurn(twinId, 0, '第一次提问', `第一次回答包含 ${twinTerm}。`, 50_000);
insertTurn(twinId, 1, '中间提问', '中间回答没有命中词。', 50_000);
const twinSecond = insertTurn(twinId, 2, '第二次提问', `第二次回答也包含 ${twinTerm}。`, 50_000);

const pageTerm = `批量分页关键词${tag}`;
for (let index = 0; index < 23; index++) {
  const id = insertConversation('page' + index, 'local-user', `${pageTerm} 第 ${String(index + 1).padStart(2, '0')} 条`, { offset: 60_000 + index });
  if (index === 0) conversations.page = { id, title: `${pageTerm} 第 01 条` };
}

const deletedTerm = `删除后不再命中词${tag}`;
const deletedId = insertConversation('deleted', 'local-user', deletedTerm, { offset: 70_000 });

const ownerPrivateTitle = `越权隔离暗号${tag}`;
const ownerId = insertConversation('other', otherId, ownerPrivateTitle, { offset: 80_000 });
insertTurn(ownerId, 0, '越权问题', `${ownerPrivateTitle} 的私密回答。`, 80_000);

sql(`BEGIN;\nINSERT INTO accounts (id,email,email_verified) VALUES (${quote(otherId)},${quote(otherUsername)},true);\n`
  + statements.join(';\n') + ';\nCOMMIT;');
execFileSync(join(target.state, 'bin', 'db'), ['set-password', otherId, otherUsername], {
  input: localPassword + '\n', env: { ...process.env, DATABASE_URL: target.dsn },
});

async function waitForFocusedMessage(page, messageId) {
  await page.waitForFunction((id) => {
    const element = document.getElementById('message-' + id);
    return element && document.activeElement === element && element.dataset.highlighted === 'true';
  }, messageId, { timeout: 12_000 });
}

async function waitForSearchItem(page, text) {
  const item = page.locator('.history-search-item').filter({ hasText: text }).first();
  await item.waitFor({ state: 'visible', timeout: 12_000 });
  return item;
}

try {
  clearLoginLimits(target);
  const userContext = await device();
  const otherContext = await device();
  const page = await userContext.newPage();
  const otherPage = await otherContext.newPage();
  await login(page, target, 'user');
  await login(otherPage, target, otherUsername);
  const input = page.getByRole('searchbox', { name: '搜索历史会话', exact: true });

  // Title hit opens the conversation without a message anchor.
  await input.fill(titleTerm);
  const titleItem = await waitForSearchItem(page, titleTitle);
  assert.match(await titleItem.innerText(), /标题匹配/);
  assert.ok(await titleItem.locator('mark').count() > 0, 'title match is highlighted');
  await titleItem.locator('a').click();
  await page.getByRole('heading', { name: titleTitle, exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('conversation'), titleId);
  assert.equal(new URL(page.url()).searchParams.get('message'), null);

  // Archived conversations remain searchable, both by title and by answer body.
  await input.fill(`Budget Report ${tag}`);
  const archivedTitleItem = await waitForSearchItem(page, archivedTitle);
  assert.match(await archivedTitleItem.innerText(), /已归档/);
  await archivedTitleItem.locator('a').click();
  await page.getByRole('heading', { name: archivedTitle, exact: true }).waitFor();
  assert.equal(await page.locator('.archived-status').isVisible(), true);

  await input.fill(`COBALT-${tag} 98765`);
  const archivedMessageItem = await waitForSearchItem(page, `COBALT-${tag}`);
  assert.match(await archivedMessageItem.innerText(), /已归档/);
  assert.match(await archivedMessageItem.innerText(), /助手回答/);
  assert.ok(await archivedMessageItem.locator('mark').count() >= 2, 'English/number terms are highlighted');
  await archivedMessageItem.locator('a').click();
  await waitForFocusedMessage(page, archivedTarget.assistantID);
  assert.match(page.url(), new RegExp('message=' + archivedTarget.assistantID));

  // Multiple hits in one conversation are separate results and open separately.
  await input.fill(twinTerm);
  await page.locator('.history-search-item').nth(1).waitFor();
  const twinItems = page.locator('.history-search-item');
  assert.equal(await twinItems.count(), 2);
  const twinLinks = await twinItems.locator('a').evaluateAll((links) => links.map((link) => link.getAttribute('href')));
  const filledTwinIds = twinLinks.map((href) => new URL(href, user).searchParams.get('message')).sort();
  assert.deepEqual(filledTwinIds, [twinFirst.assistantID, twinSecond.assistantID].sort());
  for (const [index, expected] of [[0, twinLinks[0]], [1, twinLinks[1]]]) {
    const messageId = new URL(expected, user).searchParams.get('message');
    await twinItems.nth(index).locator('a').click();
    await waitForFocusedMessage(page, messageId);
  }

  // Opening the long conversation normally only loads the latest 40 messages.
  await input.fill('');
  await page.getByRole('navigation', { name: '云端对话' }).getByRole('button', { name: longTitle, exact: true }).waitFor();
  const latestDetailResponse = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === `/v1/conversations/${longId}` && response.request().method() === 'GET' &&
      url.searchParams.get('limit') === '40' && !url.searchParams.has('around');
  });
  await page.getByRole('navigation', { name: '云端对话' }).getByRole('button', { name: longTitle, exact: true }).click();
  const latestDetail = await (await latestDetailResponse).json();
  assert.equal(latestDetail.messages.some(({ id }) => id === oldTarget.assistantID), false, 'latest window excludes the old answer');
  await page.getByRole('heading', { name: longTitle, exact: true }).waitFor();
  await page.locator('.messages .user').last().waitFor();
  assert.equal(await page.locator('#message-' + oldTarget.assistantID).count(), 0, 'old answer is outside the loaded range');
  assert.equal(await page.getByText(oldAnswerText, { exact: false }).count(), 0, 'old answer is not in the DOM');

  const recalledSource = page.getByRole('link', { name: '历史助手消息', exact: true });
  assert.equal(await recalledSource.getAttribute('href'), recallSourceURL);
  const [sourceTab] = await Promise.all([page.waitForEvent('popup'), recalledSource.click()]);
  await waitForFocusedMessage(sourceTab, oldTarget.assistantID);
  await sourceTab.close();

  // Chinese text found only in an old answer opens the on-demand message window.
  await input.fill(`旧回答专属暗号${tag}`);
  const oldItem = await waitForSearchItem(page, `旧回答专属暗号${tag}`);
  assert.match(await oldItem.innerText(), /助手回答/);
  assert.ok(await oldItem.locator('mark').count() > 0);
  assert.ok(await oldItem.locator('time').getAttribute('datetime'));
  const aroundRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === `/v1/conversations/${longId}` && url.searchParams.get('around') === oldTarget.assistantID;
  });
  await oldItem.locator('a').click();
  await aroundRequest;
  await waitForFocusedMessage(page, oldTarget.assistantID);
  await page.locator('#message-' + oldTarget.assistantID).getByText(oldAnswerText, { exact: false }).waitFor();
  const targetBounds = await page.locator('#message-' + oldTarget.assistantID).boundingBox();
  assert.ok(targetBounds && targetBounds.y >= 0 && targetBounds.y + targetBounds.height <= 840, 'old answer scrolled into view');
  assert.ok(await page.getByRole('button', { name: '加载更新消息' }).isVisible(), 'the window around the old message is partial and can load newer messages on demand');

  // Copy the locator link and reopen it in a fresh page of the same account.
  await oldItem.locator('.history-search-copy').click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(new URL(copied).searchParams.get('conversation'), longId);
  assert.equal(new URL(copied).searchParams.get('message'), oldTarget.assistantID);
  const reopened = await userContext.newPage();
  await reopened.goto(copied);
  await reopened.getByRole('heading', { name: longTitle, exact: true }).waitFor();
  await waitForFocusedMessage(reopened, oldTarget.assistantID);
  await reopened.locator('#message-' + oldTarget.assistantID).getByText(oldAnswerText, { exact: false }).waitFor();

  // A turn submitted elsewhere must appear after the intervening history.
  const otherTabText = `另一标签页追问 ${tag}`;
  const otherTabTurn = await (await api(userContext, user, '/v1/conversations/' + longId + '/turns', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: { content: otherTabText, modelId: 'mock-a/chat' },
  })).json();
  await reopened.getByRole('button', { name: '加载更新消息' }).click();
  await reopened.locator('#message-' + otherTabTurn.assistantMessageId + ' .turn-overview[data-status="completed"]').waitFor({ timeout: 20_000 });
  const fullHistory = await (await api(userContext, user, '/v1/conversations/' + longId)).json();
  assert.deepEqual(await reopened.locator('.messages article[id^="message-"]').evaluateAll((messages) =>
    messages.map(({ id }) => id.slice('message-'.length))), fullHistory.messages.map(({ id }) => id));
  await reopened.goto(copied);
  await waitForFocusedMessage(reopened, oldTarget.assistantID);

  // Share selection uses the full history even while chat shows an old window.
  await reopened.route((url) => url.pathname === '/v1/conversation-share-capabilities', (route) =>
    route.fulfill({ json: { enabled: true, maxMessages: 500, maxFiles: 20 } }));
  await reopened.getByRole('button', { name: '分享会话', exact: true }).click();
  const shareDialog = reopened.getByRole('dialog', { name: '分享会话' });
  await shareDialog.getByLabel('当前全部').check();
  await shareDialog.getByText(`已选 ${fullHistory.messages.length} 条消息`, { exact: false }).waitFor();
  await shareDialog.getByRole('button', { name: '关闭', exact: true }).click();

  // Continue the conversation from the reopened original chat.
  const followUpText = `沿着刚才的验收清单继续追问 ${tag}`;
  await reopened.getByRole('textbox', { name: '消息', exact: true }).fill(followUpText);
  await reopened.getByRole('button', { name: '发送', exact: true }).click();
  await reopened.locator('.messages .user').filter({ hasText: followUpText }).waitFor();
  await reopened.locator('.messages .assistant').last().locator('.turn-overview[data-status="completed"]').waitFor({ timeout: 20_000 });
  const continued = await (await api(userContext, user, '/v1/conversations/' + longId)).json();
  assert.ok(continued.messages.some(({ role, content }) => role === 'user' && content === followUpText), 'follow-up persisted in original conversation');
  await reopened.close();

  // Search pagination: 23 title hits arrive as 20 + 3.
  await input.fill(pageTerm);
  await page.getByText('找到 20 条结果，还有更多', { exact: true }).waitFor();
  assert.equal(await page.locator('.history-search-item').count(), 20);
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await page.getByText('找到 23 条结果', { exact: true }).waitFor();
  assert.equal(await page.locator('.history-search-item').count(), 23);
  assert.equal(await page.getByRole('button', { name: '加载更多', exact: true }).count(), 0);

  // A delayed older request cannot overwrite a newer query, and loading state is visible.
  await input.fill('');
  let holdOldPage = true;
  const raceHandler = async (route) => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (holdOldPage && query === pageTerm) {
      holdOldPage = false;
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
    try { await route.continue(); } catch { /* The client aborted this request. */ }
  };
  await page.route(searchPath, raceHandler);
  await input.fill(pageTerm);
  await page.waitForRequest((request) => new URL(request.url()).searchParams.get('q') === pageTerm, { timeout: 5_000 });
  await page.getByText('正在搜索…', { exact: true }).waitFor();
  await input.fill(`旧回答专属暗号${tag}`);
  await waitForSearchItem(page, `旧回答专属暗号${tag}`);
  await page.waitForTimeout(1_100);
  assert.equal(await page.locator('.history-search-item').count(), 1, 'old delayed results did not overwrite the new query');
  assert.equal(await page.getByText('找到 20 条结果，还有更多', { exact: true }).count(), 0);
  await page.unroute(searchPath, raceHandler);

  // Failure keeps the input and retries the same query.
  let failOnce = true;
  const failureHandler = async (route) => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (failOnce && query === titleTerm) {
      failOnce = false;
      return route.fulfill({
        status: 500, contentType: 'application/json',
        body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: '模拟搜索失败' } }),
      });
    }
    return route.continue();
  };
  await page.route(searchPath, failureHandler);
  await input.fill(titleTerm);
  await page.getByRole('alert').filter({ hasText: '模拟搜索失败' }).waitFor();
  assert.equal(await input.inputValue(), titleTerm);
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await waitForSearchItem(page, titleTitle);
  await page.unroute(searchPath, failureHandler);

  // No-result state and keyboard/exit-search focus restoration.
  await input.fill(`完全不存在的搜索词${tag}`);
  await page.getByText('没有找到匹配的对话或消息', { exact: true }).waitFor();
  await input.fill(titleTerm);
  await input.press('Enter');
  await waitForSearchItem(page, titleTitle);
  await input.press('Escape');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '搜索历史会话');
  assert.equal(await input.inputValue(), '');
  await page.getByRole('navigation', { name: '云端对话' }).waitFor();
  await input.fill(titleTerm);
  await waitForSearchItem(page, titleTitle);
  await input.focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('history-search-clear')), true);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '搜索历史会话');
  assert.equal(await input.inputValue(), '');
  await input.fill(titleTerm);
  const keyboardItem = await waitForSearchItem(page, titleTitle);
  await keyboardItem.locator('a').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: titleTitle, exact: true }).waitFor();

  // Deletion removes a conversation from later searches.
  await input.fill(deletedTerm);
  await waitForSearchItem(page, deletedTerm);
  sql(`DELETE FROM conversations WHERE id=${quote(deletedId)}`);
  await input.press('Enter');
  await page.getByText('没有找到匹配的对话或消息', { exact: true }).waitFor();

  // Accounts cannot see each other's results, snippets, or locator links.
  await input.fill(ownerPrivateTitle);
  await page.getByText('没有找到匹配的对话或消息', { exact: true }).waitFor();
  const ownerInput = otherPage.getByRole('searchbox', { name: '搜索历史会话', exact: true });
  await ownerInput.fill(`旧回答专属暗号${tag}`);
  await otherPage.getByText('没有找到匹配的对话或消息', { exact: true }).waitFor();
  const ownerSearch = await (await api(otherContext, user, '/v1/conversations/search?q=' + encodeURIComponent(`旧回答专属暗号${tag}`))).json();
  assert.equal(ownerSearch.items.length, 0);
  const ownSearch = await (await api(userContext, user, '/v1/conversations/search?q=' + encodeURIComponent(ownerPrivateTitle))).json();
  assert.equal(ownSearch.items.length, 0);
  await api(otherContext, user, '/v1/conversations/' + archivedId + '?limit=40&around=' + archivedTarget.assistantID, { status: 404 });
  await otherPage.goto(user + '/?conversation=' + longId + '&message=' + oldTarget.assistantID);
  await otherPage.getByText('无法加载对话，请重试。', { exact: true }).waitFor();
  assert.equal(await otherPage.getByText(oldAnswerText, { exact: false }).count(), 0, 'locator link does not leak another account message');
  assert.equal(await otherPage.getByRole('heading', { name: longTitle, exact: true }).count(), 0);

  // Narrow screen: opening a search result closes the drawer and focuses the target.
  const narrow = await userContext.newPage();
  await narrow.setViewportSize({ width: 390, height: 844 });
  await narrow.goto(user);
  await narrow.getByRole('button', { name: '会话列表', exact: true }).click();
  const narrowInput = narrow.getByRole('searchbox', { name: '搜索历史会话', exact: true });
  await narrowInput.fill(`旧回答专属暗号${tag}`);
  const narrowItem = await waitForSearchItem(narrow, `旧回答专属暗号${tag}`);
  await narrowItem.locator('a').click();
  await waitForFocusedMessage(narrow, oldTarget.assistantID);
  assert.equal(await narrow.locator('#conversation-history').isHidden(), true, 'narrow sidebar closes after opening a result');
  const narrowBounds = await narrow.locator('#message-' + oldTarget.assistantID).boundingBox();
  assert.ok(narrowBounds && narrowBounds.y >= 0 && narrowBounds.y + narrowBounds.height <= 844, 'target is visible on narrow screen');
  assert.equal(await narrow.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'narrow layout does not overflow horizontally');

  console.log('Passed conversation search: title/message hits, Chinese and English snippets, archived results, pagination, stale-request protection, retry, keyboard focus, cross-account denial, deletion, on-demand old-message loading, copied locator links, follow-up continuation, and narrow-screen targeting.');
} finally {
  await browser.close();
}
