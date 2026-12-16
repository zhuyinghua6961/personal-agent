import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig } from './local-config.mjs';

const target = localConfig('auth-test');
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const desktopViewport = { width: 1280, height: 820 };
const mobileViewport = { width: 375, height: 812 };
const suffix = Date.now().toString(36);
const screenshotDir = process.env.REQUIREMENTS_SCREENSHOT_DIR || '';

async function fitsHorizontally(locator, width) {
  await locator.waitFor();
  const bounds = await locator.boundingBox();
  assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1, `Horizontal overflow at ${width}px`);
}

try {
  clearLoginLimits(target);

  // 1. Desktop Owner Verification
  const owner = await browser.newPage({ ignoreHTTPSErrors: true, viewport: desktopViewport });
  owner.setDefaultTimeout(15_000);
  await login(owner, target, 'owner', { entry: '/accounts', destination: '/accounts' });

  // Open via sidebar link
  await owner.getByRole('navigation', { name: '管理后台' }).getByRole('link', { name: '需求池', exact: true }).click();
  await owner.waitForURL((url) => url.pathname === '/admin/requirements');
  await owner.getByRole('heading', { name: '需求池', exact: true }).waitFor();

  const pendingTab = owner.getByRole('button', { name: '待处理', exact: true });
  const completedTab = owner.getByRole('button', { name: '已完成', exact: true });
  assert.equal(await pendingTab.getAttribute('aria-pressed'), 'true');

  // Switch to Completed (fail once to verify ListState error + 重试 recovery) and verify seeded historical records show '未记录'
  let failCompletedListOnce = true;
  const completedListRoute = async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.searchParams.get('status') === 'completed' && failCompletedListOnce) {
      failCompletedListOnce = false;
      return route.fulfill({
        status: 503,
        json: { error: { code: 'TEMPORARY_UNAVAILABLE', message: '模拟列表加载失败', requestId: 'req-e2e-list' } },
      });
    }
    return route.continue();
  };
  await owner.route('**/v1/admin/requirements?**', completedListRoute);
  await completedTab.click();
  assert.equal(await completedTab.getAttribute('aria-pressed'), 'true');
  await owner.locator('.list-state [role="alert"]').waitFor();
  await owner.getByRole('button', { name: '重试', exact: true }).click();
  await owner.unroute('**/v1/admin/requirements?**', completedListRoute);

  const searchInput = owner.getByRole('searchbox', { name: '按标题搜索需求' });
  await searchInput.fill('文档问答');
  await owner.getByRole('button', { name: '查询', exact: true }).click();
  const docRow = owner.locator('tbody tr', { hasText: '文档问答' }).first();
  await docRow.waitFor();
  await docRow.getByText('未记录', { exact: true }).waitFor();
  await searchInput.fill('');
  await owner.getByRole('button', { name: '查询', exact: true }).click();

  // Switch back to Pending
  await pendingTab.click();
  assert.equal(await pendingTab.getAttribute('aria-pressed'), 'true');

  // 2. Flow 1: Title-only create + Failure retry retaining input & Idempotency-Key + Enter submit + Focus return
  const createBtn = owner.getByRole('button', { name: '新增需求', exact: true });
  await createBtn.click();
  const createDialog = owner.getByRole('dialog', { name: '新增需求' });
  const titleInput = createDialog.getByLabel(/标题/);
  await titleInput.waitFor();
  assert.equal(await titleInput.evaluate((el) => document.activeElement === el), true, 'Title input receives initial focus');

  const quickTitle = `随手需求-${suffix}`;
  const seenKeys = [];
  let failCreateOnce = true;
  const createRoute = async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    seenKeys.push(route.request().headers()['idempotency-key']);
    if (failCreateOnce) {
      failCreateOnce = false;
      return route.fulfill({
        status: 503,
        json: { error: { code: 'TEMPORARY_UNAVAILABLE', message: '模拟保存失败', requestId: 'req-e2e-create' } },
      });
    }
    return route.continue();
  };
  await owner.route('**/v1/admin/requirements', createRoute);

  await titleInput.fill(quickTitle);
  await titleInput.press('Enter');
  await createDialog.getByRole('alert').waitFor();
  assert.equal(await titleInput.inputValue(), quickTitle, 'Title preserved after create failure');

  await createDialog.getByRole('button', { name: '保存需求', exact: true }).click();
  await createDialog.waitFor({ state: 'hidden' });
  await owner.unroute('**/v1/admin/requirements', createRoute);

  assert.equal(seenKeys.length, 2);
  assert.ok(seenKeys[0] && seenKeys[0] === seenKeys[1], 'Retry reuses the same Idempotency-Key');
  assert.equal(await createBtn.evaluate((el) => document.activeElement === el), true, 'Focus returns to 新增需求');

  const quickRow = owner.locator('tbody tr', { hasText: quickTitle }).first();
  await quickRow.waitFor();
  await quickRow.getByText('未排期', { exact: true }).waitFor();

  // 3. Flow 5: Direct historical completed feature entry (without completedAt -> 未记录)
  const historyTitle = `历史已交付-${suffix}`;
  await createBtn.click();
  await createDialog.getByLabel(/标题/).fill(historyTitle);
  await createDialog.getByRole('button', { name: '已完成（补录历史）', exact: true }).click();
  await createDialog.getByLabel('实际完成时间（选填）').waitFor();
  await createDialog.getByRole('button', { name: '录入已完成', exact: true }).click();
  await createDialog.waitFor({ state: 'hidden' });
  assert.equal(await createBtn.evaluate((el) => document.activeElement === el), true, 'Focus returns to 新增需求 after historical create');
  assert.equal(await completedTab.getAttribute('aria-pressed'), 'true', 'Auto-switches to 已完成 tab');
  const historyRow = owner.locator('tbody tr', { hasText: historyTitle }).first();
  await historyRow.waitFor();
  await historyRow.getByText('未记录', { exact: true }).waitFor();

  // 4. Flow 3: Edit dueDate (fill & clear -> null) + 409 REVISION_CONFLICT preserves input & reloads
  await pendingTab.click();
  await quickRow.waitFor();
  const editTrigger = quickRow.getByRole('button', { name: '编辑', exact: true });
  await editTrigger.click();
  const editDialog = owner.getByRole('dialog', { name: '编辑需求' });
  await editDialog.getByLabel('说明（选填）').fill('初版说明');
  await editDialog.getByLabel('预计完成日期（选填）').fill('2028-02-29');
  await editDialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await editDialog.waitFor({ state: 'hidden' });
  await quickRow.getByText('2028-02-29', { exact: true }).waitFor();
  assert.equal(
    await quickRow.getByRole('button', { name: '编辑', exact: true }).evaluate((el) => document.activeElement === el),
    true,
    'Focus returns to row 编辑 button after edit save',
  );

  // Clear dueDate -> 未排期
  await quickRow.getByRole('button', { name: '编辑', exact: true }).click();
  await editDialog.getByRole('button', { name: '清空日期', exact: true }).click();
  await editDialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await editDialog.waitFor({ state: 'hidden' });
  await quickRow.getByText('未排期', { exact: true }).waitFor();

  // Trigger real 409 REVISION_CONFLICT
  const listResp = await api(owner.context(), target.origins.user, `/v1/admin/requirements?status=pending&q=${encodeURIComponent(quickTitle)}`);
  const listData = await listResp.json();
  const targetRecord = listData.items.find((item) => item.title === quickTitle);
  assert.ok(targetRecord);

  await quickRow.getByRole('button', { name: '编辑', exact: true }).click();
  const draftDesc = `本地草稿说明-${suffix}`;
  await editDialog.getByLabel('说明（选填）').fill(draftDesc);

  // Concurrent edit from server bumps revision
  const concurrentEdit = await api(owner.context(), target.origins.user, `/v1/admin/requirements/${targetRecord.id}`, {
    method: 'PATCH',
    data: { revision: targetRecord.revision, dueDate: '2028-03-15' },
  });
  assert.equal(concurrentEdit.status(), 200, 'Concurrent edit saved');

  await editDialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await editDialog.getByText(/此需求已被其他管理员更新/).waitFor();
  assert.equal(await editDialog.getByLabel('说明（选填）').inputValue(), draftDesc, 'Draft preserved on 409');
  assert.equal(await editDialog.getByRole('button', { name: '保存修改', exact: true }).isDisabled(), true);

  await editDialog.getByRole('button', { name: '重新加载当前记录', exact: true }).click();
  await editDialog.getByText(/已载入服务器最新版本/).waitFor();
  assert.equal(await editDialog.getByLabel('说明（选填）').inputValue(), draftDesc, 'Draft still preserved after reload');
  assert.equal(await editDialog.getByLabel('预计完成日期（选填）').inputValue(), '2028-03-15', 'Untouched field refreshes from server');
  await editDialog.getByRole('button', { name: '保存修改', exact: true }).click();
  await editDialog.waitFor({ state: 'hidden' });
  await quickRow.getByText(draftDesc).waitFor();
  await quickRow.getByText('2028-03-15', { exact: true }).waitFor();

  // 5. Flow 4: One-click Mark Completed + Failure Retry + Server Timestamp
  let failCompleteOnce = true;
  const completeRoute = async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    if (failCompleteOnce) {
      failCompleteOnce = false;
      return route.fulfill({
        status: 503,
        json: { error: { code: 'TEMPORARY_UNAVAILABLE', message: '模拟完成失败', requestId: 'req-e2e-complete' } },
      });
    }
    return route.continue();
  };
  await owner.route('**/v1/admin/requirements/*/completion', completeRoute);

  await quickRow.getByRole('button', { name: '标记完成', exact: true }).click();
  const retryCompleteBtn = owner.getByRole('button', { name: '重试标记完成', exact: true });
  await retryCompleteBtn.waitFor();
  assert.equal(await retryCompleteBtn.evaluate((el) => document.activeElement === el), true, 'Focus moves to 重试标记完成');
  await quickRow.waitFor(); // Row stays in pending

  await retryCompleteBtn.click();
  await owner.unroute('**/v1/admin/requirements/*/completion', completeRoute);
  await quickRow.waitFor({ state: 'hidden' });
  await owner.getByRole('status').getByText(new RegExp(`已将「${quickTitle}」标记为已完成`)).waitFor();

  await completedTab.click();
  const completedQuickRow = owner.locator('tbody tr', { hasText: quickTitle }).first();
  await completedQuickRow.waitFor();
  assert.equal(await completedQuickRow.getByText('未记录', { exact: true }).count(), 0, 'Server recorded completedAt');

  // 6. Flow 2: Roadmap Candidate Multi-Select Modal (Cross-search & cross-page selection retention + import failure retry + Esc focus return)
  await pendingTab.click();
  const importBtn = owner.getByRole('button', { name: '从路线图添加', exact: true });
  await importBtn.click();
  const candDialog = owner.getByRole('dialog', { name: '从路线图添加' });
  const candSearch = candDialog.getByRole('searchbox', { name: '按标题搜索路线图候选' });
  await candSearch.waitFor();
  assert.equal(await candSearch.evaluate((el) => document.activeElement === el), true, 'Candidate search gets initial focus');

  // Esc closes and returns focus
  await owner.keyboard.press('Escape');
  await candDialog.waitFor({ state: 'hidden' });
  assert.equal(await importBtn.evaluate((el) => document.activeElement === el), true, 'Esc restores focus to 从路线图添加');

  // Re-open with 2-per-page limit override to exercise BOTH cross-page AND cross-search selection retention against real candidates
  const pageLimitRoute = async (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set('limit', '2');
    return route.continue({ url: url.toString() });
  };
  await owner.route('**/v1/admin/requirements/candidates**', pageLimitRoute);

  await importBtn.click();
  await candDialog.locator('.candidate-option').first().waitFor();
  const firstCandTitle = (await candDialog.locator('.candidate-option strong').first().textContent()).trim();
  await candDialog.locator('.candidate-option input[type="checkbox"]').first().check();
  await candDialog.getByText('已选 1 项').waitFor();

  // Go to page 2 and select another candidate
  await candDialog.getByRole('button', { name: '下一页', exact: true }).click();
  await candDialog.getByText('含其他搜索/分页已保留 1 项').waitFor();
  const page2CandTitle = (await candDialog.locator('.candidate-option strong').first().textContent()).trim();
  assert.notEqual(page2CandTitle, firstCandTitle);
  await candDialog.locator('.candidate-option input[type="checkbox"]').first().check();
  await candDialog.getByText('已选 2 项').waitFor();

  // Search filter retains both selections
  await candSearch.fill(firstCandTitle);
  await candDialog.getByRole('button', { name: '查询', exact: true }).click();
  await candDialog.getByText('已选 2 项').waitFor();
  await candDialog.getByText('含其他搜索/分页已保留 1 项').waitFor();

  // Fail import once, verify selections retained, then retry succeeds
  let failImportOnce = true;
  const importRoute = async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    if (failImportOnce) {
      failImportOnce = false;
      return route.fulfill({
        status: 503,
        json: { error: { code: 'TEMPORARY_UNAVAILABLE', message: '模拟导入失败', requestId: 'req-e2e-import' } },
      });
    }
    return route.continue();
  };
  await owner.route('**/v1/admin/requirements/import', importRoute);

  await candDialog.getByRole('button', { name: '加入待处理', exact: true }).click();
  await candDialog.getByRole('alert').waitFor();
  await candDialog.getByText('已选 2 项').waitFor();

  await candDialog.getByRole('button', { name: '加入待处理', exact: true }).click();
  await candDialog.waitFor({ state: 'hidden' });
  await owner.unroute('**/v1/admin/requirements/import', importRoute);
  await owner.unroute('**/v1/admin/requirements/candidates**', pageLimitRoute);

  assert.equal(await importBtn.evaluate((el) => document.activeElement === el), true, 'Focus returns to 从路线图添加 after import');
  await owner.getByRole('status').getByText('已从路线图加入 2 条需求到待处理。').waitFor();
  await owner.locator('tbody tr', { hasText: firstCandTitle }).first().waitFor();
  await owner.locator('tbody tr', { hasText: page2CandTitle }).first().waitFor();

  if (screenshotDir) {
    await owner.screenshot({ path: `${screenshotDir}/live-desktop-light.png` });
    await owner.getByRole('button', { name: '主题：深色', exact: true }).click();
    await owner.waitForTimeout(260);
    await owner.screenshot({ path: `${screenshotDir}/live-desktop-dark.png` });
    await owner.getByRole('button', { name: '主题：跟随系统', exact: true }).click();
    await owner.waitForTimeout(200);
  }

  // 7. Operator Access + Narrow Mobile Viewport (375x812) + Modal Scrolling Verification
  const operator = await browser.newPage({ ignoreHTTPSErrors: true, viewport: desktopViewport });
  operator.setDefaultTimeout(15_000);
  await login(operator, target, 'operator', { entry: '/requirements', destination: '/requirements' });
  await operator.setViewportSize(mobileViewport);
  await operator.reload();
  await operator.getByRole('heading', { name: '需求池', exact: true }).waitFor();

  // Verify no horizontal clipping at 375px
  await fitsHorizontally(operator.getByRole('button', { name: '从路线图添加', exact: true }), mobileViewport.width);
  await fitsHorizontally(operator.getByRole('button', { name: '新增需求', exact: true }), mobileViewport.width);
  await fitsHorizontally(operator.getByRole('button', { name: '待处理', exact: true }), mobileViewport.width);
  await fitsHorizontally(operator.getByRole('button', { name: '已完成', exact: true }), mobileViewport.width);
  await fitsHorizontally(operator.getByRole('searchbox', { name: '按标题搜索需求' }), mobileViewport.width);

  // Verify mobile drawer shows 需求池 for operator & Esc returns focus to menu button
  const menuBtn = operator.getByRole('button', { name: '打开菜单', exact: true });
  await menuBtn.click();
  await operator.getByRole('dialog', { name: '管理导航' }).getByRole('link', { name: '需求池', exact: true }).waitFor();
  await operator.keyboard.press('Escape');
  assert.equal(await menuBtn.evaluate((el) => document.activeElement === el), true, 'Menu button focus restored');

  // Open candidate modal on mobile and verify header/footer pinned inside 812px viewport and body scrollable
  await operator.getByRole('button', { name: '从路线图添加', exact: true }).click();
  const mobileCandDialog = operator.getByRole('dialog', { name: '从路线图添加' });
  await mobileCandDialog.waitFor();
  const dialogMetrics = await mobileCandDialog.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const footer = el.querySelector('.panel-footer')?.getBoundingClientRect();
    const body = el.querySelector('.panel-body');
    return {
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      footerBottom: footer?.bottom ?? 0,
      bodyOverflowY: body ? getComputedStyle(body).overflowY : '',
    };
  });
  assert.ok(dialogMetrics.left >= 0 && dialogMetrics.right <= mobileViewport.width + 1, 'Mobile modal fits horizontally');
  assert.ok(dialogMetrics.footerBottom <= mobileViewport.height + 1, 'Mobile modal footer stays inside viewport');
  assert.equal(dialogMetrics.bodyOverflowY, 'auto', 'Mobile modal body is scrollable');

  if (screenshotDir) {
    await operator.waitForTimeout(260);
    await operator.screenshot({ path: `${screenshotDir}/live-mobile-modal-light.png` });
    await operator.keyboard.press('Escape');
    await mobileCandDialog.waitFor({ state: 'hidden' });
    await operator.emulateMedia({ colorScheme: 'dark' });
    await operator.waitForTimeout(260);
    await operator.screenshot({ path: `${screenshotDir}/live-mobile-list-dark.png` });
  }

  console.log('verify-requirements: ALL CHECKS PASSED');
} finally {
  await browser.close();
}
