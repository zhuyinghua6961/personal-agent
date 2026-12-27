import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectSessionArtifacts,
  collectSessionWebSources,
  collectTurnWebSources,
  deriveSessionTitle,
  formatCompactTokens,
  formatEffortLabel,
  formatFileSize,
  formatRelativeTime,
  shortSessionId,
  summarizeExecutionsUsage,
  workspaceShortLabel,
} from './localUiHelpers.ts';
import type { LocalExecution, LocalTurn } from './contract';

test('formatRelativeTime formats Chinese relative durations cleanly', () => {
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  assert.equal(formatRelativeTime(undefined, now), '');
  assert.equal(formatRelativeTime('invalid', now), '');
  assert.equal(formatRelativeTime('2026-12-26T11:59:30.000Z', now), '刚刚');
  assert.equal(formatRelativeTime('2026-12-26T11:45:00.000Z', now), '15分钟');
  assert.equal(formatRelativeTime('2026-12-26T09:00:00.000Z', now), '3小时');
  assert.equal(formatRelativeTime('2026-12-23T12:00:00.000Z', now), '3天');
  assert.equal(formatRelativeTime('2026-12-12T12:00:00.000Z', now), '2周');
  assert.equal(formatRelativeTime('2026-10-20T12:00:00.000Z', now), '2个月');
});

test('formatCompactTokens, formatEffortLabel, formatFileSize, shortSessionId, and deriveSessionTitle', () => {
  assert.equal(formatCompactTokens(420), '420');
  assert.equal(formatCompactTokens(8420), '8.4K');
  assert.equal(formatCompactTokens(1_620_000), '1.6M');
  assert.equal(formatEffortLabel(''), '默认');
  assert.equal(formatEffortLabel('medium'), '中');
  assert.equal(formatEffortLabel('high'), '高');
  assert.equal(formatEffortLabel('custom'), 'custom');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2.0 KB');
  assert.equal(formatFileSize(24 * 1024), '24 KB');
  assert.equal(formatFileSize(2.5 * 1024 * 1024), '2.5 MB');
  assert.equal(shortSessionId('ae8ffd58-947a-41b4-b65c-32661a532b01'), 'ae8ffd58…2b01');
  assert.equal(deriveSessionTitle('  这里面\n都有什么文件  '), '这里面 都有什么文件');
  assert.equal(deriveSessionTitle('这是一条非常非常长的第一轮对话提问用来测试截断效果是否正常'), '这是一条非常非常长的第一轮对话提问用来测试截断效…');
});

test('workspaceShortLabel extracts basename and falls back safely', () => {
  assert.equal(workspaceShortLabel('/Users/demo/Desktop/personal-agent/'), 'personal-agent');
  assert.equal(workspaceShortLabel('C:\\Users\\demo\\project'), 'project');
  assert.equal(workspaceShortLabel(null, '未绑定工作区'), '未绑定工作区');
});

test('summarizeExecutionsUsage and collectSessionArtifacts aggregate session data', () => {
  const exec1: LocalExecution = {
    id: 'e1', sessionId: 's1', turnId: 't1', kind: 'model', state: 'succeeded',
    targets: [], events: [], results: [], artifacts: [],
    call: { name: 'answer', usage: { inputTokens: 6000, outputTokens: 2400 } },
  };
  const exec2: LocalExecution = {
    id: 'e2', sessionId: 's1', turnId: 't1', kind: 'create', state: 'succeeded',
    targets: [], events: [{ state: 'succeeded', at: '2026-12-26T10:04:00.000Z' }],
    results: [], artifacts: [{ path: '/ws/NOTES.md', name: 'NOTES.md', identity: 'id1' }],
  };
  const exec3: LocalExecution = {
    id: 'e3', sessionId: 's1', turnId: 't2', kind: 'modify', state: 'succeeded',
    targets: [], events: [{ state: 'succeeded', at: '2026-12-26T10:10:00.000Z' }],
    results: [], artifacts: [{ path: '/ws/NOTES.md', name: 'NOTES.md', identity: 'id2' }],
  };
  const usage = summarizeExecutionsUsage([exec1, exec2]);
  assert.deepEqual(usage, { input: 6000, output: 2400, total: 8400 });

  const turns: LocalTurn[] = [
    { id: 't1', workspacePath: '/ws', instructions: '', createdAt: '2026-12-26T10:00:00.000Z', cancelled: false, messages: [] },
    { id: 't2', workspacePath: '/ws', instructions: '', createdAt: '2026-12-26T10:09:00.000Z', cancelled: false, messages: [] },
  ];
  const byTurn = new Map<string, LocalExecution[]>([['t1', [exec1, exec2]], ['t2', [exec3]]]);
  const artifacts = collectSessionArtifacts(turns, byTurn);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].name, 'NOTES.md');
  assert.equal(artifacts[0].kindLabel, '修改文本');
  assert.equal(artifacts[0].execution.id, 'e3');
});

test('collectTurnWebSources and collectSessionWebSources dedupe snapshots, ignore raw search snippets, and sort newest-first', () => {
  const browserSource = {
    url: 'https://docs.example.com/guide',
    title: '使用指南',
    kind: 'page_body' as const,
    captureMethod: 'desktop_browser' as const,
    snapshotId: 'snap-browser-1',
    fetchedAt: '2026-12-27T10:00:00.000Z',
  };
  const fetchSource = {
    url: 'https://example.org/changelog',
    title: '变更日志',
    kind: 'page_body' as const,
    snapshotId: 'snap-fetch-2',
    fetchedAt: '2026-12-27T10:05:00.000Z',
  };
  const rawSearchResult = {
    url: 'https://unopened.example.com/result',
    title: '未打开的搜索结果',
    kind: 'search_summary' as const,
    snapshotId: 'snap-search-9',
  };

  const t1: LocalTurn = {
    id: 't1', workspacePath: '/ws', instructions: '', createdAt: '2026-12-27T10:00:00.000Z', cancelled: false,
    modelRun: { id: 'm1', modelId: 'deepseek/chat', status: 'succeeded', webSources: [browserSource] },
    messages: [],
  };
  const t2: LocalTurn = {
    id: 't2', workspacePath: '/ws', instructions: '', createdAt: '2026-12-27T10:05:00.000Z', cancelled: false,
    modelRun: { id: 'm2', modelId: 'deepseek/chat', status: 'failed' },
    messages: [],
  };
  const byTurn = new Map<string, LocalExecution[]>([
    ['t1', [
      {
        id: 'e-search', sessionId: 's1', turnId: 't1', kind: 'network', state: 'succeeded',
        targets: [], events: [], results: [], artifacts: [],
        call: { name: 'web_search', stage: 'web_search', sources: [rawSearchResult] },
      },
      {
        id: 'e-browser', sessionId: 's1', turnId: 't1', kind: 'network', state: 'succeeded',
        targets: [], events: [], results: [], artifacts: [],
        call: { name: 'web_browser', stage: 'web_browser', sources: [{ ...browserSource, clipped: true }] },
      },
    ]],
    ['t2', [
      {
        id: 'e-fetch', sessionId: 's1', turnId: 't2', kind: 'network', state: 'succeeded',
        targets: [], events: [], results: [], artifacts: [],
        call: { name: 'web_fetch', stage: 'web_fetch', sources: [fetchSource] },
      },
    ]],
  ]);

  const t1Sources = collectTurnWebSources(t1, byTurn.get('t1') ?? []);
  assert.equal(t1Sources.length, 1);
  assert.equal(t1Sources[0].snapshotId, 'snap-browser-1');
  assert.equal(t1Sources[0].clipped, true);

  const sessionSources = collectSessionWebSources([t1, t2], byTurn);
  assert.deepEqual(sessionSources.map((item) => item.source.snapshotId), ['snap-fetch-2', 'snap-browser-1']);
  assert.deepEqual(sessionSources.map((item) => item.turnIndex), [2, 1]);
});
