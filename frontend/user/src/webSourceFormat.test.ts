import assert from 'node:assert/strict';
import test from 'node:test';
import {
  browserFailureInfo,
  formatBrowserSnapshotParagraphs,
  formatWebSourceHost,
  formatWebSourceTarget,
  isPlainPrimaryClick,
  isRedundantWebResultCount,
  normalizeComparableWebUrl,
  stripSnapshotFragment,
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

test('stripSnapshotFragment removes #snapshot-* fragments while preserving normal hashes', () => {
  assert.equal(
    stripSnapshotFragment('https://www.electronjs.org/docs/latest/api/web-contents-view#snapshot-9fa48ced-7494-41d3-81b8-ca0c1b860d6a'),
    'https://www.electronjs.org/docs/latest/api/web-contents-view',
  );
  assert.equal(
    stripSnapshotFragment('https://www.electronjs.org/docs/latest/api/web-contents-view#methods'),
    'https://www.electronjs.org/docs/latest/api/web-contents-view#methods',
  );
  assert.equal(stripSnapshotFragment('http://localhost:5173/'), 'http://localhost:5173/');
  assert.equal(stripSnapshotFragment(''), '');
});

test('normalizeComparableWebUrl ignores fragment and trailing slash for snapshot matching', () => {
  assert.equal(
    normalizeComparableWebUrl('https://www.ElectronJS.org/docs/latest/api/web-contents-view/#snapshot-123'),
    normalizeComparableWebUrl('https://www.electronjs.org/docs/latest/api/web-contents-view'),
  );
  assert.equal(
    normalizeComparableWebUrl('https://example.com/?q=1'),
    'https://example.com/?q=1',
  );
  assert.notEqual(
    normalizeComparableWebUrl('https://example.com/search?q=1'),
    normalizeComparableWebUrl('https://example.com/search?q=2'),
  );
  assert.equal(normalizeComparableWebUrl('https://example.com/[已脱敏]'), '');
  assert.equal(normalizeComparableWebUrl('javascript:alert(1)'), '');
});

test('isPlainPrimaryClick accepts only unmodified left clicks', () => {
  assert.equal(isPlainPrimaryClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }), true);
  assert.equal(isPlainPrimaryClick({ button: 0, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }), false);
  assert.equal(isPlainPrimaryClick({ button: 0, metaKey: false, ctrlKey: true, shiftKey: false, altKey: false }), false);
  assert.equal(isPlainPrimaryClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: true, altKey: false }), false);
  assert.equal(isPlainPrimaryClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: true }), false);
  assert.equal(isPlainPrimaryClick({ button: 1, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }), false);
});
