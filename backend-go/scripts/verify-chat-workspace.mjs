import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login, setBuiltinFixtureKey } from './app-login-fixture.mjs';
import { localConfig, pgBin } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const root = '/v1/conversations';
const drafts = '/v1/attachments/drafts';
const marker = randomUUID().slice(0, 8);
const initial = 'workspace-title ' + marker;
const manual = '手动标题 ' + marker;
const suggested = '摘要参考标题 ' + marker;
const file = { name: '待发送.txt', mimeType: 'text/plain', buffer: Buffer.from('第 1 行\n第 2 行\n附件回归代号\n') };
const device = () => browser.newContext({ viewport: { width: 1440, height: 840 }, ignoreHTTPSErrors: true });
const send = (page) => page.getByRole('button', { name: '发送', exact: true });
const box = (page) => page.getByRole('textbox', { name: '消息' });
const web = (page) => page.getByRole('button', { name: '本轮联网' });
const history = (page) => page.getByRole('navigation', { name: '云端对话' });
const sql = (command) => execFileSync(join(pgBin(), 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-Atc', command], { encoding: 'utf8' }).trim();

try {
  clearLoginLimits(target);
  const first = await device(), second = await device();
  const owner = await device();
  await login(await owner.newPage(), target, 'owner', { entry: '/builtin-tools', destination: '/builtin-tools' });
  await setBuiltinFixtureKey(owner, user);
  const page = await first.newPage(), peer = await second.newPage();
  await login(page, target, 'user');
  await login(peer, target, 'user');
  const selection = page.getByRole('combobox', { name: '模型' });
  await selection.selectOption('mock-b/chat');
  assert.equal(await web(page).count(), 0);
  await selection.selectOption('mock-a/chat');

  const prior = await (await api(first, user, root)).json();
  const picker = page.getByLabel('选择附件');
  const openPicker = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '添加内容' }).click();
  await page.getByRole('button', { name: '添加文件' }).click();
  await (await openPicker).setFiles([]);
  await picker.setInputFiles({ ...file, name: '取消.txt' });
  await page.getByText('待发送', { exact: true }).waitFor();
  await page.getByRole('button', { name: '移除 取消.txt' }).click();
  // Earlier turns can still advance the account event cursor during draft operations.
  assert.deepEqual((await (await api(first, user, root)).json()).conversations, prior.conversations);

  const uploadKeys = [];
  let staged;
  await page.route(user + drafts, async (route) => {
    const response = await route.fetch();
    assert.equal(response.status(), 201, await response.text());
    uploadKeys.push(route.request().headers()['idempotency-key']);
    const result = await response.json();
    if (uploadKeys.length === 1) {
      staged = result.id;
      await route.abort('timedout');
    } else {
      assert.equal(result.id, staged);
      await route.fulfill({ response });
    }
  });
  await picker.setInputFiles(file);
  await page.getByRole('button', { name: '重试上传' }).click();
  await page.getByText('待发送', { exact: true }).waitFor();
  assert.equal(uploadKeys.length, 2);
  assert.equal(uploadKeys[0], uploadKeys[1]);

  const keys = [];
  let turn;
  await page.route(user + root, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    assert.equal(Object.hasOwn(route.request().postDataJSON(), 'webEnabled'), false);
    const response = await route.fetch();
    assert.equal(response.status(), 202, await response.text());
    keys.push(route.request().headers()['idempotency-key']);
    const result = await response.json();
    if (keys.length === 1) {
      turn = result;
      await route.abort('timedout');
    } else {
      assert.deepEqual(result, turn);
      await route.fulfill({ response });
    }
  });
  await box(page).fill(initial);
  await send(page).click();
  await page.getByText('发送未获确认，请重试。').waitFor();
  assert.equal((await (await api(first, user, root + '/' + turn.id)).json()).conversation.title, initial);
  await api(peer.context(), user, root + '/' + turn.id, { method: 'PATCH', data: { title: manual } });
  await send(page).click();
  await page.getByRole('heading', { name: manual }).waitFor();
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  await page.unroute(user + root);
  await page.locator('.assistant').getByText('Mock A / mock-chat-v1', { exact: false }).waitFor();
  await page.locator('.turn-overview[data-status="completed"]').waitFor();
  assert.match(await page.locator('.assistant').first().innerText(), /附件回归代号/);
  assert.equal(await page.locator('.messages article header').filter({ hasText: 'mock-a' }).count(), 0);
  assert.equal(await page.locator('.messages .user header').count(), 0);
  await history(peer).getByRole('button', { name: manual, exact: true }).click();
  const path = root + '/' + turn.id;
  const detail = await (await api(first, user, path)).json();
  assert.equal(detail.conversation.title, manual);
  assert.equal(detail.messages[1].web, undefined);
  const { files } = await (await api(first, user, path + '/files')).json();
  assert.deepEqual(files.map(({ id, messageId }) => [id, messageId]), [[staged, turn.userMessageId]]);
  await page.getByRole('button', { name: '定位 待发送.txt 的来源消息' }).click();
  await page.waitForFunction((id) => document.activeElement?.id === 'message-' + id, turn.userMessageId);
  await page.getByRole('button', { name: '预览 待发送.txt', exact: true }).click();
  await page.locator('#sidebar-files').getByText('第 1 行', { exact: false }).waitFor();

  sql(`INSERT INTO conversation_context_summaries
    (conversation_id,through_position,through_message_id,summary,prompt_version,model_id,upstream_model,config_version_id)
    SELECT m.conversation_id,m.position,m.id,'{"goals":[],"constraints":[],"facts":["${initial}"],"decisions":[],"todos":[]}',
      t.prompt_version,t.model_id,'mock-chat-v1',t.config_version_id
    FROM conversation_messages m JOIN conversation_turns t ON t.id=m.turn_id WHERE m.id='${turn.assistantMessageId}'`);
  const renameAction = page.getByRole('button', { name: '对话操作：' + manual });
  await renameAction.click();
  await page.getByRole('button', { name: '重命名', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '重命名对话' });
  await dialog.getByRole('button', { name: suggested }).click();
  assert.equal(await dialog.getByLabel('对话标题').inputValue(), suggested);
  assert.equal((await (await api(first, user, path)).json()).conversation.title, manual);
  await dialog.getByRole('button', { name: '保存' }).click();
  await peer.getByRole('heading', { name: suggested }).waitFor();

  for (const [question, tool, source, url] of [
    ['搜索最新信息', '搜索网页', '网页搜索来源', 'https://example.com/search'],
    ['读取 https://example.com/read', '读取网页', '链接读取来源', 'https://example.com/read'],
  ]) {
    await box(page).fill(question);
    await send(page).click();
    await page.locator('.messages .user').getByText(question, { exact: true }).waitFor();
    await peer.locator('.messages .user').getByText(question, { exact: true }).waitFor();
    const process = page.locator('.assistant .turn-process').last().and(page.locator('[data-state="completed"]'));
    await process.locator('summary').click();
    await process.locator('.turn-stage').filter({ hasText: tool }).getByText('已完成', { exact: true }).waitFor();
    const peerProcess = peer.locator('.assistant .turn-process').last().and(peer.locator('[data-state="completed"]'));
    await peerProcess.locator('summary').click();
    const citation = peerProcess.locator('.turn-stage').filter({ hasText: '采用网页资料' }).getByRole('button', { name: source, exact: true });
    await citation.click();
    const preview = peer.getByRole('dialog', { name: source });
    assert.equal(await preview.getByRole('link', { name: '打开原网页' }).getAttribute('href'), url);
    await preview.getByRole('button', { name: '关闭网页资料' }).click();
    await page.waitForFunction(() => !document.querySelector('.messages [data-status="queued"], .messages [data-status="generating"]'));
  }
  await peer.reload();
  await history(peer).getByRole('button', { name: suggested, exact: true }).click();
  const recovered = peer.locator('.assistant .turn-process').last();
  await recovered.locator('summary').click();
  await recovered.locator('.turn-stage').filter({ hasText: '采用网页资料' }).getByRole('button', { name: '链接读取来源', exact: true }).waitFor();

  const left = page.getByRole('separator', { name: '调整对话列表宽度' });
  const right = page.getByRole('separator', { name: '调整对话侧栏宽度' });
  const width = async (handle) => Number(await handle.getAttribute('aria-valuenow'));
  const boundary = await left.boundingBox();
  const original = await width(left);
  await page.mouse.move(boundary.x + boundary.width / 2, boundary.y + 70);
  await page.mouse.down();
  await page.mouse.move(boundary.x + 70, boundary.y + 70, { steps: 3 });
  await page.mouse.up();
  const resized = await width(left);
  assert.ok(resized > original);
  const rightBefore = await width(right);
  await right.press('ArrowLeft');
  assert.equal(await width(right), rightBefore + 16);
  assert.equal(await width(left), resized);
  await page.getByRole('button', { name: '收起对话侧栏' }).click();
  await right.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '对话侧栏', exact: true }).click();
  assert.equal(await width(right), rightBefore + 16);
  await page.reload();
  await left.waitFor();
  assert.equal(await width(left), resized);
  assert.equal(await width(right), rightBefore + 16);
  await page.setViewportSize({ width: 390, height: 844 });
  await left.waitFor({ state: 'hidden' });
  await right.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await box(page).fill('移动端发送按钮');
  await send(page).click({ trial: true });
  await page.getByRole('button', { name: '会话列表' }).click();
  await page.getByRole('button', { name: '收起会话列表' }).click();
  await page.getByRole('button', { name: '对话侧栏', exact: true }).click();
  await page.getByRole('button', { name: '收起对话侧栏' }).click();
  await send(page).click({ trial: true });
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.getByRole('button', { name: '添加内容' }).click();
  await page.getByRole('button', { name: '添加技能' }).click();
  const search = page.getByRole('combobox', { name: '搜索技能' });
  await search.fill('文档');
  await search.press('Enter');
  await page.getByRole('button', { name: '移除技能 文档总结' }).click();
  assert.equal(await box(page).evaluate((node) => document.activeElement === node), true);
  const skillName = '周报整理 ' + marker;
  const skillRequest = '帮我把工作记录整理成周报，技能名称：' + skillName;
  await box(page).fill('/skills 创建');
  await page.getByRole('option', { name: /创建技能/ }).waitFor();
  await box(page).press('Enter');
  assert.equal(await box(page).inputValue(), '/skills 创建技能 ');
  await box(page).fill('/skills 创建技能 ' + skillRequest);
  await page.getByRole('button', { name: '移除技能 创建技能' }).waitFor();
  await send(page).click();
  const draft = page.getByRole('region', { name: '技能草稿' });
  await draft.getByText(skillName, { exact: true }).waitFor();
  await draft.getByText('查看执行说明').click();
  await draft.getByText('先列成果，再列计划。').waitFor();
  const privateSkills = (await (await api(first, user, '/v1/skill-market')).json()).installed;
  assert.ok(!privateSkills.some(({ name }) => name === skillName), 'draft requires confirmation');
  await draft.getByRole('button', { name: '保存技能' }).click();
  await draft.getByRole('status').getByText('已保存').waitFor();

  await box(page).fill('/skills ' + skillName + ' 做一份本周进展');
  await send(page).click();
  await page.getByText('成果与计划已整理').waitFor();
  const market = page.getByRole('button', { name: '技能市场' });
  await market.click();
  await page.getByRole('tab', { name: '发现' }).press('ArrowRight');
  const installed = page.getByRole('tab', { name: '已安装' });
  assert.equal(await installed.getAttribute('aria-selected'), 'true');
  await page.getByRole('searchbox', { name: '搜索市场技能' }).fill(skillName);
  await page.getByRole('button', { name: '发布 ' + skillName }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认发布' }).click();
  await page.getByText('我创建的 · 已发布').waitFor();
  await page.getByRole('button', { name: '禁用 ' + skillName }).click();
  await page.getByRole('button', { name: '启用 ' + skillName }).waitFor();
  const { installed: afterDisable, discover } = await (await api(first, user, '/v1/skill-market')).json();
  const skill = afterDisable.find(({ name }) => name === skillName);
  assert.equal(skill.state, 'disabled');
  assert.ok(discover.some(({ id }) => id === skill.id));
  assert.ok(!(await (await api(first, user, '/v1/skills')).json()).skills.some(({ id }) => id === skill.id));
  const disabled = await api(first, user, root, {
    method: 'POST', status: 422, headers: { 'Idempotency-Key': randomUUID() },
    data: { content: '调用「' + skillName + '」技能做本周周报', modelId: 'mock-a/chat' },
  });
  assert.equal((await disabled.json()).error.code, 'SKILL_DISABLED');
  await page.getByRole('button', { name: '启用 ' + skillName }).click();
  await page.getByRole('button', { name: '禁用 ' + skillName }).waitFor();
  await page.getByRole('button', { name: '删除 ' + skillName }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click();
  await page.getByText('没有匹配的技能。').waitFor();
  const removed = await api(first, user, root, {
    method: 'POST', status: 422, headers: { 'Idempotency-Key': randomUUID() },
    data: { content: '整理本周进展', modelId: 'mock-a/chat', skillId: skill.id },
  });
  assert.equal((await removed.json()).error.code, 'SKILL_NOT_INSTALLED');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.getByRole('tab', { name: '发现' }).click();
  await page.getByRole('button', { name: '安装', exact: true }).click();
  await page.getByRole('tabpanel').getByText('已安装', { exact: true }).waitFor();
  console.log('Passed workspace regression, skill picker, conversational creation and invocation, marketplace, and disabled/deleted dispatch');
} finally {
  await browser.close();
}
