import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describeTraceStep,
  formatTraceDuration,
  isInternalPlumbingStep,
  listTraceAttempts,
  relativeWorkspacePath,
  segmentTraceSteps,
  stepBadge,
  traceHeaderText,
} from './localTraceModel.ts';
import type { LocalExecution, LocalTurn } from './contract.d.ts';

function makeExecution(overrides: Partial<LocalExecution>): LocalExecution {
  return {
    id: overrides.id ?? 'exec-1',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    attemptId: 'att-1',
    kind: 'model',
    state: 'succeeded',
    targets: [],
    events: [{ at: '2026-12-24T09:00:00.000Z', state: 'succeeded' }],
    results: [],
    artifacts: [],
    ...overrides,
  };
}

test('formatTraceDuration formats milliseconds, seconds, and minutes cleanly', () => {
  assert.equal(formatTraceDuration(420), '420 毫秒');
  assert.equal(formatTraceDuration(7800), '7.8 秒');
  assert.equal(formatTraceDuration(60_000), '1 分');
  assert.equal(formatTraceDuration(110_000), '1 分 50 秒');
  assert.equal(formatTraceDuration(3_725_000), '1 小时 2 分 5 秒');
});

test('relativeWorkspacePath strips workspace prefix cleanly and preserves out-of-workspace paths', () => {
  assert.equal(relativeWorkspacePath('/tmp/ws/src/app.ts', '/tmp/ws'), 'src/app.ts');
  assert.equal(relativeWorkspacePath('/tmp/ws', '/tmp/ws'), '.');
  assert.equal(relativeWorkspacePath('/etc/hosts', '/tmp/ws'), '/etc/hosts');
});

test('listTraceAttempts hides internal plumbing, preserves legacy & new reasoning, and aggregates usage', () => {
  const turn: LocalTurn = {
    id: 'turn-1',
    workspacePath: '/tmp/ws',
    instructions: '',
    createdAt: '2026-12-24T09:00:00.000Z',
    cancelled: false,
    modelRun: {
      id: 'att-1',
      modelId: 'deepseek/chat',
      status: 'succeeded',
      startedAt: '2026-12-24T09:00:00.000Z',
      finishedAt: '2026-12-24T09:01:50.000Z',
    },
    messages: [
      { id: 'm1', role: 'user', content: '检查镜像包' },
      { id: 'm2', role: 'assistant', content: '已核对完成。' },
    ],
  };

  const records: LocalExecution[] = [
    makeExecution({ id: 'e-intent', kind: 'model', call: { name: 'intent', stage: 'intent' } }),
    makeExecution({ id: 'e-harness', kind: 'model', call: { name: 'harness', stage: 'harness' } }),
    makeExecution({
      id: 'e-reason-new',
      kind: 'reasoning',
      call: { name: 'reasoning', stage: 'reasoning', summary: 'Check if exported tar matches current images' },
    }),
    makeExecution({
      id: 'e-reason-legacy',
      kind: 'model',
      call: { name: 'reasoning', result: 'Confirmed: tar is stale' },
    }),
    makeExecution({
      id: 'e-cmd',
      kind: 'command',
      command: {
        spec: { tool: 'git_status', input: '.' },
        process: {
          executable: '/usr/bin/git',
          args: ['status', '--short'],
          cwd: '/tmp/ws',
          stdout: ' M .env\n',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutUtf8: true,
          exitCode: 0,
          signal: null,
          end: 'exited',
        },
        steps: {},
      },
    }),
    makeExecution({
      id: 'e-model',
      kind: 'model',
      call: { name: 'deepseek/chat', stage: 'model', usage: { inputTokens: 1000, outputTokens: 250 } },
    }),
    makeExecution({
      id: 'e-answer',
      kind: 'model',
      call: { name: 'answer', stage: 'answer', usage: { inputTokens: 200, outputTokens: 80 } },
    }),
  ];

  const [attempt] = listTraceAttempts(turn, records);
  assert.equal(attempt.visibleSteps.length, 3);
  assert.deepEqual(attempt.visibleSteps.map((s) => s.id), ['e-reason-new', 'e-reason-legacy', 'e-cmd']);
  assert.deepEqual(attempt.usage, { inputTokens: 1200, outputTokens: 330 });
  assert.equal(attempt.segments.length, 1);
  assert.equal(attempt.segments[0].kind, 'group');
  if (attempt.segments[0].kind === 'group') {
    assert.equal(attempt.segments[0].title, '执行了命令');
  }
  assert.equal(describeTraceStep(attempt.visibleSteps[0], '/tmp/ws').action, '思考');
  assert.equal(describeTraceStep(attempt.visibleSteps[1], '/tmp/ws').action, '思考');
  assert.equal(describeTraceStep(attempt.visibleSteps[2], '/tmp/ws').summary, 'git status');
  assert.equal(stepBadge(attempt.visibleSteps[2]), null);
});

test('segmentTraceSteps splits action groups around commentary items', () => {
  const steps: LocalExecution[] = [
    makeExecution({ id: '1', kind: 'reasoning', call: { name: 'reasoning', summary: 'First thought' } }),
    makeExecution({ id: '2', kind: 'command', command: { spec: { tool: 'read', input: '.env' }, process: { executable: '/bin/cat', args: ['.env'], cwd: '/tmp/ws', stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, stdoutUtf8: true, exitCode: 0, signal: null, end: 'exited' }, steps: {} } }),
    makeExecution({ id: '3', kind: 'model', call: { name: 'commentary', stage: 'commentary', summary: '那个包已经过期，先看 `.env` 再重新导出。' } }),
    makeExecution({ id: '4', kind: 'read', targets: [{ path: '/tmp/ws/.env', effect: 'read' }] }),
  ];

  const segments = segmentTraceSteps(steps);
  assert.equal(segments.length, 3);
  assert.equal(segments[0].kind, 'group');
  assert.equal(segments[1].kind, 'commentary');
  assert.equal(segments[2].kind, 'group');
  if (segments[0].kind === 'group') assert.equal(segments[0].title, '执行了命令');
  if (segments[2].kind === 'group') assert.equal(segments[2].title, '查阅了文件');
});

test('failed model step is not hidden as internal plumbing and header text formats clearly', () => {
  const failed = makeExecution({ id: 'f1', kind: 'model', state: 'failed', call: { name: 'model', stage: 'model', code: 'UPSTREAM_ERROR' } });
  assert.equal(isInternalPlumbingStep(failed), false);
  assert.equal(stepBadge(failed)?.tone, 'danger');
  assert.equal(traceHeaderText('succeeded', '1 分 50 秒'), '已完成，用时 1 分 50 秒');
  assert.equal(traceHeaderText('pending', '8 秒'), '等待审批，已用时 8 秒');
});
