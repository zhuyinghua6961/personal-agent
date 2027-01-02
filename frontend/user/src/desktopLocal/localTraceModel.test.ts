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

test('web_browser steps show target host while running, title on completion, and Chinese failure without bogus count', () => {
  const running = makeExecution({
    id: 'wb-run',
    kind: 'network',
    state: 'running',
    call: { name: 'web_browser', stage: 'web_browser', summary: 'https://docs.example.com/releases/v3' },
  });
  const runningDesc = describeTraceStep(running, null);
  assert.equal(runningDesc.action, '浏览器读取');
  assert.equal(runningDesc.summary, 'docs.example.com/releases/v3');
  assert.equal(runningDesc.monoSummary, true);
  assert.equal(traceHeaderText('running', '3.2 秒', running, null), '正在浏览器读取 docs.example.com，已用时 3.2 秒');

  const failed = makeExecution({
    id: 'wb-fail',
    kind: 'network',
    state: 'failed',
    call: { name: 'web_browser', stage: 'web_browser', code: 'BROWSER_LOGIN_REQUIRED', result: '返回 0 个来源' },
  });
  const failedDesc = describeTraceStep(failed, null);
  assert.equal(failedDesc.action, '浏览器读取');
  assert.match(failedDesc.summary, /需要登录/);

  const done = makeExecution({
    id: 'wb-ok',
    kind: 'network',
    state: 'succeeded',
    call: {
      name: 'web_browser',
      stage: 'web_browser',
      summary: 'https://docs.example.com/releases/v3',
      result: '返回 1 个来源',
      sources: [{ url: 'https://docs.example.com/releases/v3', title: 'v3 发布说明', snapshotId: 'snap-1', captureMethod: 'desktop_browser' }],
    },
  });
  const doneDesc = describeTraceStep(done, null);
  assert.equal(doneDesc.summary, 'v3 发布说明');
  assert.equal(doneDesc.monoSummary, false);
});

test('parallel readonly batches group mixed bash and file reads in itemIndex order and show parallel header status', () => {
  const batchId = 'batch-decision-1';
  const bash1 = makeExecution({
    id: 'b-1',
    kind: 'command',
    state: 'running',
    batchId,
    batchIndex: 1,
    command: {
      spec: { tool: 'bash_readonly', input: 'src', command: 'rg -n TODO .', label: '搜索待办' },
      process: {
        executable: '/bin/bash',
        args: ['--noprofile', '--norc', '-c', 'rg -n TODO .'],
        cwd: '/tmp/ws/src',
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutUtf8: true,
        exitCode: null,
        signal: null,
      },
      steps: {},
    },
  });
  const bash0 = makeExecution({
    id: 'b-0',
    kind: 'command',
    state: 'succeeded',
    batchId,
    batchIndex: 0,
    command: {
      spec: { tool: 'bash_readonly', input: '.', command: 'git status --short' },
      process: {
        executable: '/bin/bash',
        args: ['--noprofile', '--norc', '-c', 'git status --short'],
        cwd: '/tmp/ws',
        stdout: 'M a.ts\n',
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
  });
  const fileRead = makeExecution({
    id: 'b-2',
    kind: 'read',
    state: 'running',
    batchId,
    batchIndex: 2,
    targets: [{ path: '/tmp/ws/package.json', effect: 'read' }],
  });

  // Pass out-of-order steps to ensure batchIndex sorting works cleanly.
  const segments = segmentTraceSteps([bash1, fileRead, bash0]);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].kind, 'group');
  if (segments[0].kind === 'group') {
    assert.equal(segments[0].parallel, true);
    assert.equal(segments[0].batchId, batchId);
    assert.deepEqual(segments[0].steps.map((s) => s.id), ['b-0', 'b-1', 'b-2']);
    assert.equal(segments[0].title, '并行执行 3 项只读操作（2 条命令 · 1 项文件）（1 已完成 · 2 进行中）');
  }

  const bash1Desc = describeTraceStep(bash1, '/tmp/ws');
  assert.equal(bash1Desc.action, '只读 Bash');
  assert.equal(bash1Desc.summary, '搜索待办 · [src] rg -n TODO .');
  assert.equal(bash1Desc.monoSummary, false);

  const bash0Desc = describeTraceStep(bash0, '/tmp/ws');
  assert.equal(bash0Desc.action, '只读 Bash');
  assert.equal(bash0Desc.summary, 'git status --short');
  assert.equal(bash0Desc.monoSummary, true);

  assert.equal(
    traceHeaderText('running', '1.5 秒', bash1, '/tmp/ws', [bash1, fileRead]),
    '正在并行执行 2 项操作，已用时 1.5 秒',
  );
  assert.equal(
    traceHeaderText('running', '2 秒', bash1, '/tmp/ws', [bash0, bash1]),
    '正在并行运行 2 条命令，已用时 2 秒',
  );
});
