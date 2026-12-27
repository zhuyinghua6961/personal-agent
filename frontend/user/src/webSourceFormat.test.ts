import assert from 'node:assert/strict';
import test from 'node:test';
import {
  browserFailureInfo,
  formatBrowserSnapshotParagraphs,
  formatWebSourceHost,
  formatWebSourceTarget,
  isRedundantWebResultCount,
  webSourceCaptureLabel,
} from './webSourceFormat.ts';

test('browserFailureInfo maps known and unknown BROWSER_* error codes to Chinese explanations', () => {
  const login = browserFailureInfo('BROWSER_LOGIN_REQUIRED');
  assert.ok(login);
  assert.match(login.message, /登录/);
  assert.ok(login.hint);

  const blocked = browserFailureInfo('BROWSER_URL_BLOCKED');
  assert.ok(blocked);
  assert.match(blocked.message, /受限|阻止/);

  const unknownBrowser = browserFailureInfo('BROWSER_SOME_NEW_ERROR');
  assert.deepEqual(unknownBrowser, { message: '内置浏览器未能读取该网页' });

  assert.equal(browserFailureInfo('MCP_TIMEOUT'), undefined);
  assert.equal(browserFailureInfo(undefined), undefined);
});

test('webSourceCaptureLabel distinguishes desktop browser, search summary, and page body', () => {
  assert.equal(webSourceCaptureLabel({ captureMethod: 'desktop_browser', kind: 'page_body' }), '浏览器读取');
  assert.equal(webSourceCaptureLabel({ kind: 'search_summary' }), '搜索摘要');
  assert.equal(webSourceCaptureLabel({ kind: 'page_body' }), '页面正文');
  assert.equal(webSourceCaptureLabel({}), '页面正文');
});

test('formatWebSourceHost and formatWebSourceTarget clean URLs safely and strip query/hash', () => {
  assert.equal(formatWebSourceHost('https://www.docs.github.com/en/actions?token=abc#top'), 'docs.github.com');
  assert.equal(formatWebSourceTarget('https://www.docs.github.com/en/actions/?a=1#frag'), 'docs.github.com/en/actions');
  assert.equal(formatWebSourceTarget('https://example.com/'), 'example.com');
  assert.equal(formatWebSourceHost('javascript:alert(1)'), '');
  assert.equal(formatWebSourceTarget('https://example.com/[已脱敏]'), '');
});

test('formatBrowserSnapshotParagraphs splits single-newline browser extracts into clean paragraphs', () => {
  const raw = 'Release Notes\nElectron 35 introduces Chromium 134.\n\n# Not a heading\n  Line with spaces  \n';
  assert.deepEqual(formatBrowserSnapshotParagraphs(raw), [
    'Release Notes',
    'Electron 35 introduces Chromium 134.',
    '# Not a heading',
    'Line with spaces',
  ]);
});

test('isRedundantWebResultCount flags only web_browser/web_fetch count strings', () => {
  assert.equal(isRedundantWebResultCount('web_browser', '返回 0 个来源'), true);
  assert.equal(isRedundantWebResultCount('web_browser', '返回 1 个来源'), true);
  assert.equal(isRedundantWebResultCount('web_fetch', '返回 1 个来源'), true);
  assert.equal(isRedundantWebResultCount('web_search', '返回 5 个来源'), false);
  assert.equal(isRedundantWebResultCount('web_browser', '其他详情'), false);
});
