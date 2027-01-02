import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { describeCommand } from '../src/local-command-process';
import { LocalCommands } from '../src/local-commands';
import { LocalBrowserScreenshotStore } from '../src/local-browser-screenshots';
import { LocalExecutionError, LocalExecutions } from '../src/local-execution';
import { LocalHarness } from '../src/local-harness';
import { LocalStore } from '../src/local-store';

async function until<T>(read: () => T | undefined) {
  for (let i = 0; i < 300; i++) {
    const value = read();
    if (value !== undefined) return value;
    await delay(5);
  }
  assert.fail('Expected harness run to advance');
}

test('LocalHarness preserves reasoning kind, cloud stage, summary, and usage', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-harness-')));
  const store = new LocalStore(join(root, 'workspace.sqlite'));
  const files = new LocalExecutions(store, () => {});
  const commands = new LocalCommands(store, files, {
    unavailable: async () => 'unsupported',
    run: async () => assert.fail('Command should not run'),
  }, () => {});
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const remoteSessionId = randomUUID();
  const remoteTurnId = randomUUID();
  store.update({ type: 'create-project', id: projectId, name: 'Trace', instructions: '' });
  store.update({ type: 'create-session', id: sessionId, projectId, title: 'Trace' });

  const harness = new LocalHarness(
    store,
    files,
    commands,
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/v1/profile') return Response.json({ accountId: 'acc-1' });
      if (path === '/v1/conversations') return Response.json({ id: remoteSessionId, turnId: remoteTurnId });
      if (path === '/v1/conversations/' + remoteSessionId) {
        return Response.json({
          lastEventId: '1',
          messages: [{
            id: randomUUID(),
            turnId: remoteTurnId,
            role: 'assistant',
            content: '完成。',
            status: 'completed',
            executionSteps: [
              {
                id: 'step-intent',
                stepKey: 'intent',
                kind: 'intent',
                status: 'completed',
                startedAt: '2026-12-24T09:00:00.000Z',
                finishedAt: '2026-12-24T09:00:00.100Z',
                durationMs: 100,
              },
              {
                id: 'step-reasoning',
                stepKey: 'reasoning',
                kind: 'reasoning',
                status: 'completed',
                summary: 'Checking workspace tar checksum with token=sk-secret1234567890',
                startedAt: '2026-12-24T09:00:00.100Z',
                finishedAt: '2026-12-24T09:00:01.100Z',
                durationMs: 1000,
              },
              {
                id: 'step-model',
                stepKey: 'model',
                kind: 'model',
                status: 'completed',
                modelId: 'deepseek/chat',
                startedAt: '2026-12-24T09:00:01.100Z',
                finishedAt: '2026-12-24T09:00:02.000Z',
                durationMs: 900,
                activity: { usage: { inputTokens: 120, outputTokens: 45 } },
              },
            ],
          }],
        });
      }
      return Response.json({});
    },
    () => {},
    () => {},
    () => 'https://example.test',
  );

  t.after(async () => {
    await harness.shutdown();
    await commands.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const attemptId = randomUUID();
  harness.start({ id: attemptId, sessionId, turnId, modelId: 'deepseek/chat', content: '检查一下' }, 'https://example.test');
  await until(() => store.modelRun(attemptId)?.status === 'succeeded' ? true : undefined);

  const records = store.executions(sessionId);
  const reasoning = records.find((item) => item.kind === 'reasoning');
  assert.ok(reasoning, 'Expected reasoning step to keep kind=reasoning');
  assert.equal(reasoning.call?.stage, 'reasoning');
  assert.equal(reasoning.call?.summary, 'Checking workspace tar checksum with token=[已脱敏]');

  const intent = records.find((item) => item.call?.stage === 'intent');
  assert.ok(intent);
  assert.equal(intent.kind, 'model');

  const model = records.find((item) => item.call?.stage === 'model');
  assert.ok(model);
  assert.deepEqual(model.call?.usage, { inputTokens: 120, outputTokens: 45 });
});

test('LocalHarness sends bound status, syncs offline turns, and completes clarification replies', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-harness-bound-')));
  const workspaceDir = join(root, 'resume-dir');
  mkdirSync(workspaceDir);
  const store = new LocalStore(join(root, 'workspace.sqlite'));
  const files = new LocalExecutions(store, () => {});
  const commands = new LocalCommands(store, files, {
    unavailable: async () => 'unsupported',
    run: async () => assert.fail('Command should not run'),
  }, () => {});
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const offlineTurnId = randomUUID();
  const turn1Id = randomUUID();
  const turn2Id = randomUUID();
  const remoteSessionId = randomUUID();
  const remoteTurn1Id = randomUUID();
  const remoteTurn2Id = randomUUID();
  store.update({ type: 'create-project', id: projectId, name: 'Resume', instructions: '中文回答。' });
  store.setWorkspace(projectId, workspaceDir);
  store.update({ type: 'create-session', id: sessionId, projectId, title: 'Resume' });
  store.update({ type: 'append-turn', id: offlineTurnId, sessionId, content: '离线先记一下：重点看后端经历' });

  const postedBodies: Record<string, unknown>[] = [];
  let turnIndex = 0;

  const harness = new LocalHarness(
    store,
    files,
    commands,
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === '/v1/profile') return Response.json({ accountId: 'acc-1', localWorkspaceBound: true });
      if (request.method === 'POST' && (path === '/v1/conversations' || path === `/v1/conversations/${remoteSessionId}/turns`)) {
        const body = await request.json() as Record<string, unknown>;
        postedBodies.push(body);
        turnIndex++;
        return turnIndex === 1
          ? Response.json({ id: remoteSessionId, turnId: remoteTurn1Id })
          : Response.json({ turnId: remoteTurn2Id });
      }
      if (path === '/v1/conversations/' + remoteSessionId) {
        return Response.json({
          lastEventId: String(turnIndex),
          messages: turnIndex === 1
            ? [{
                id: randomUUID(),
                turnId: remoteTurn1Id,
                role: 'assistant',
                content: '请补充以下信息。',
                status: 'completed',
                clarification: {
                  rootTurnId: remoteTurn1Id,
                  round: 1,
                  questions: [{ id: 'scope', prompt: '要筛选哪类岗位？', required: true }],
                },
              }]
            : [{
                id: randomUUID(),
                turnId: remoteTurn2Id,
                role: 'assistant',
                content: '已按后端岗位整理完毕。',
                status: 'completed',
              }],
        });
      }
      return Response.json({});
    },
    () => {},
    () => {},
    () => 'https://example.test',
  );

  t.after(async () => {
    await harness.shutdown();
    await commands.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const att1 = randomUUID();
  harness.start({ id: att1, sessionId, turnId: turn1Id, modelId: 'deepseek/chat', content: '这里面都有什么文件', mcpMode: 'auto' }, 'https://example.test');
  await until(() => store.modelRun(att1)?.status === 'succeeded' ? true : undefined);

  const firstBody = postedBodies[0] as { localWorkspace?: { bound?: boolean; files: boolean; commands: boolean; instructions: string } };
  assert.equal(firstBody.localWorkspace?.bound, true);
  assert.equal(firstBody.localWorkspace?.files, true);
  assert.equal(firstBody.localWorkspace?.commands, false);
  assert.match(firstBody.localWorkspace?.instructions ?? '', /重点看后端经历/);

  const viewAfter1 = store.view();
  const savedTurn1 = viewAfter1.turns.find((item) => item.id === turn1Id);
  assert.equal(savedTurn1?.modelRun?.remoteTurnId, remoteTurn1Id);
  assert.equal(savedTurn1?.modelRun?.clarification?.questions[0].prompt, '要筛选哪类岗位？');

  const att2 = randomUUID();
  harness.start({
    id: att2, sessionId, turnId: turn2Id, modelId: 'deepseek/chat', content: '要筛选哪类岗位？：后端',
    clarificationReply: { turnId: remoteTurn1Id, answers: [{ questionId: 'scope', text: '后端' }] },
    mcpMode: 'auto',
  }, 'https://example.test');
  await until(() => store.modelRun(att2)?.status === 'succeeded' ? true : undefined);

  const secondBody = postedBodies[1] as Record<string, unknown>;
  assert.equal(secondBody.content, '');
  assert.equal(secondBody.mcpMode, undefined);
  assert.deepEqual(secondBody.clarificationReply, { turnId: remoteTurn1Id, answers: [{ questionId: 'scope', text: '后端' }] });
  const savedTurn2 = store.view().turns.find((item) => item.id === turn2Id);
  assert.equal(savedTurn2?.modelRun?.clarificationReplyTo, remoteTurn1Id);
});

test('LocalHarness enables browser reads without a workspace and opens the saved citation', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-browser-')));
  const store = new LocalStore(join(root, 'workspace.sqlite'));
  const files = new LocalExecutions(store, () => {});
  const commands = new LocalCommands(store, files, {
    unavailable: async () => 'unsupported',
    run: async () => assert.fail('Command should not run'),
  }, () => {});
  const projectId = randomUUID(), sessionId = randomUUID(), turnId = randomUUID();
  const remoteSessionId = randomUUID(), remoteTurnId = randomUUID(), callId = randomUUID();
  const scope = { sessionId, turnId };
  const url = 'https://example.org/releases';
  const source = { url, title: 'Release information', snapshotId: randomUUID(), captureMethod: 'desktop_browser' };
  const snapshot = { ...source, text: 'Actual browser evidence.', clipped: false };
  const detailPath = '/v1/conversations/' + remoteSessionId;
  const turnPath = detailPath + '/turns/' + remoteTurnId;
  const expiresAt = new Date(Date.now() + 20_000).toISOString();
  let claimed = 0, reads = 0, receipts = 0;
  store.update({ type: 'create-project', id: projectId, name: 'Browser', instructions: '' });
  store.update({ type: 'create-session', id: sessionId, projectId, title: 'Browser' });
  const harness = new LocalHarness(store, files, commands, async (request) => {
    const path = new URL(request.url);
    assert.equal(request.headers.get('X-Personal-Agent-Local-Device'), store.harnessDevice());
    if (path.pathname === '/v1/profile') {
      return Response.json({ accountId: 'acc-1', localWorkspaceBound: true, localBrowserRead: true });
    }
    if (path.pathname === '/v1/conversations') {
      const body = await request.json() as { localWorkspace: { bound: boolean; browserRead: boolean } };
      assert.equal(body.localWorkspace.bound, false);
      assert.equal(body.localWorkspace.browserRead, true);
      return Response.json({ id: remoteSessionId, turnId: remoteTurnId });
    }
    if (path.pathname === detailPath) {
      if (!receipts) return Response.json({
        lastEventId: '1', messages: [{
          turnId: remoteTurnId, role: 'assistant', status: 'generating', content: '',
          steps: [{ id: 'browser-step', stepKey: 'agent-web:' + callId, kind: 'web_browser', status: 'running', startedAt: new Date().toISOString() }],
        }],
        localToolCalls: [{ callId, turnId: remoteTurnId, name: 'local_browser_read', arguments: { url: url + '?ref=test' }, expiresAt }],
      });
      return Response.json({
        lastEventId: '2', messages: [{ turnId: remoteTurnId, role: 'assistant', status: 'completed',
          content: `[Release information](${url}#snapshot-${source.snapshotId})`, web: { sources: [source] },
          steps: [{ id: 'browser-step', stepKey: 'agent-web:' + callId, kind: 'web_browser', status: 'completed', startedAt: new Date().toISOString(), activity: { sources: [source], returnedCount: 1 } }],
        }],
      });
    }
    if (path.pathname === turnPath + '/local-browser/' + callId + '/claim') {
      assert.equal(request.method, 'POST');
      claimed++;
      return Response.json({ callId, url: url + '?ref=test', expiresAt });
    }
    if (path.pathname === turnPath + '/instructions') {
      assert.equal(request.headers.get('X-Personal-Agent-Local-Result'), '1');
      assert.deepEqual(await request.json(), { callId, status: 'succeeded', result: { finalUrl: url, title: snapshot.title, text: snapshot.text, clipped: false } });
      receipts++;
      return Response.json({ callId });
    }
    if (path.pathname === detailPath + '/web-snapshots/' + source.snapshotId) {
      assert.equal(path.searchParams.get('turn'), remoteTurnId);
      return Response.json(snapshot);
    }
    if (path.pathname === '/v1/events') {
      return new Response(new ReadableStream({ start(controller) {
        request.signal.addEventListener('abort', () => controller.close(), { once: true });
      } }));
    }
    assert.fail('Unexpected browser harness request');
  }, () => {}, () => {}, () => 'https://example.test', {
    read: async (target, signal) => {
      assert.equal(target, url + '?ref=test');
      assert.equal(claimed, 1);
      const runningStep = store.executions(sessionId).find(item => item.call?.stage === 'web_browser');
      assert.equal(runningStep?.state, 'running');
      assert.equal(runningStep?.call?.summary, url);
      signal.throwIfAborted();
      reads++;
      return { finalUrl: url, title: snapshot.title, text: snapshot.text, clipped: false };
    },
  });
  t.after(async () => {
    await harness.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const attemptId = randomUUID();
  harness.start({ ...scope, id: attemptId, modelId: 'mock/chat', content: '读取发布说明' }, 'https://example.test');
  await until(() => store.modelRun(attemptId)?.status === 'succeeded' ? true : undefined);
  assert.deepEqual([claimed, reads, receipts], [1, 1, 1]);
  assert.deepEqual(store.view().turns[0]?.modelRun?.webSources, [source]);
  const completedStep = store.executions(sessionId).find(item => item.call?.stage === 'web_browser');
  assert.equal(completedStep?.call?.result, undefined);
  assert.deepEqual(completedStep?.call?.sources, [source]);
  assert.deepEqual(await harness.browserSnapshot({ ...scope, snapshotId: source.snapshotId }), snapshot);
  await assert.rejects(harness.browserSnapshot({ ...scope, snapshotId: randomUUID() }), { code: 'WEB_SNAPSHOT_NOT_FOUND' });
});

test('LocalHarness executes mixed local_bash and readonly file batch in parallel and reports receipts as each finishes', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-harness-batch-')));
  const ws = join(root, 'workspace');
  mkdirSync(ws);
  writeFileSync(join(ws, 'README.md'), '# Parallel Workspace\n');
  const store = new LocalStore(join(root, 'workspace.sqlite'));
  const files = new LocalExecutions(store, () => {});
  let bashRunning = 0;
  let bashPeak = 0;
  const largeStdout = 'X'.repeat(120_000) + '\n';
  const commands = new LocalCommands(store, files, {
    unavailable: async () => undefined,
    bashUnavailable: async () => undefined,
    async run(workspace, spec, _signal, update) {
      bashRunning++;
      bashPeak = Math.max(bashPeak, bashRunning);
      const base = { ...describeCommand(spec, workspace.path!), startedAt: new Date().toISOString() };
      update(base);
      await delay(spec.command?.includes('slow') ? 140 : 40);
      bashRunning--;
      return {
        ...base,
        stdout: spec.command?.includes('slow') ? largeStdout : 'fast-out\n',
        exitCode: 0,
        end: 'exited',
        finishedAt: new Date().toISOString(),
        durationMs: 40,
      };
    },
  }, () => {});

  const projectId = randomUUID(), sessionId = randomUUID(), turnId = randomUUID();
  const remoteSessionId = randomUUID(), remoteTurnId = randomUUID(), decisionCallId = randomUUID();
  const callSlowBash = randomUUID(), callFastBash = randomUUID(), callRead = randomUUID(), callList = randomUUID();
  store.update({ type: 'create-project', id: projectId, name: 'Batch', instructions: '' });
  store.setWorkspace(projectId, ws);
  store.update({ type: 'create-session', id: sessionId, projectId, title: 'Batch' });

  const expiresAt = new Date(Date.now() + 20_000).toISOString();
  const receivedOrder: string[] = [];
  const receiptsById = new Map<string, Record<string, unknown>>();
  let submittedWorkspace: Record<string, unknown> | undefined;

  const harness = new LocalHarness(store, files, commands, async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/v1/profile') {
      return Response.json({ accountId: 'acc-1', localWorkspaceBound: true, localBashReadonly: true, localParallelRead: true });
    }
    if (url.pathname === '/v1/conversations') {
      const body = await request.json() as { localWorkspace: Record<string, unknown> };
      submittedWorkspace = body.localWorkspace;
      return Response.json({ id: remoteSessionId, turnId: remoteTurnId });
    }
    if (url.pathname === `/v1/conversations/${remoteSessionId}/turns/${remoteTurnId}/instructions`) {
      const receipt = await request.json() as { callId: string };
      receivedOrder.push(receipt.callId);
      receiptsById.set(receipt.callId, receipt);
      return Response.json({ callId: receipt.callId });
    }
    if (url.pathname === `/v1/conversations/${remoteSessionId}`) {
      if (receiptsById.size < 4) {
        const allCalls = [
          { callId: callSlowBash, decisionCallId, itemIndex: 0, turnId: remoteTurnId, name: 'local_bash', arguments: { command: 'echo slow', cwd: '.', label: '慢命令' }, expiresAt },
          { callId: callFastBash, decisionCallId, itemIndex: 1, turnId: remoteTurnId, name: 'local_bash', arguments: { command: 'echo fast', cwd: '.', label: '快命令' }, expiresAt },
          { callId: callRead, decisionCallId, itemIndex: 2, turnId: remoteTurnId, name: 'local_read', arguments: { path: 'README.md' }, expiresAt },
          { callId: callList, decisionCallId, itemIndex: 3, turnId: remoteTurnId, name: 'local_list', arguments: { path: '.' }, expiresAt },
        ];
        return Response.json({
          lastEventId: String(receiptsById.size + 1),
          messages: [{ turnId: remoteTurnId, role: 'assistant', status: 'generating', content: '' }],
          localToolCalls: allCalls.filter((c) => !receiptsById.has(c.callId)),
        });
      }
      return Response.json({
        lastEventId: '5',
        messages: [{ turnId: remoteTurnId, role: 'assistant', status: 'completed', content: '全部并行检查完成。' }],
      });
    }
    if (url.pathname === '/v1/events') {
      return new Response(new ReadableStream({ start(controller) {
        request.signal.addEventListener('abort', () => controller.close(), { once: true });
      } }));
    }
    return Response.json({});
  }, () => {}, () => {}, () => 'https://example.test');

  t.after(async () => {
    await harness.shutdown();
    await commands.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const attemptId = randomUUID();
  harness.start({ id: attemptId, sessionId, turnId, modelId: 'deepseek/chat', content: '同时查看仓库和 README' }, 'https://example.test');
  await until(() => store.modelRun(attemptId)?.status === 'succeeded' ? true : undefined);

  assert.equal(submittedWorkspace?.bashReadonly, true);
  assert.equal(submittedWorkspace?.parallelRead, true);
  assert.equal(bashPeak, 2, 'Expected both local_bash calls to execute concurrently');
  assert.equal(receivedOrder.length, 4);
  // Slow bash (140ms) must finish AFTER fast read/list/fast bash.
  assert.equal(receivedOrder.at(-1), callSlowBash);
  // Verify > 64 KiB (120 KiB) evidence was preserved intact under the 1 MiB receipt limit.
  const slowReceipt = receiptsById.get(callSlowBash) as { result?: { command?: { stdout?: string } } };
  assert.equal(slowReceipt.result?.command?.stdout, largeStdout);

  const records = store.executions(sessionId).filter((item) => item.batchId === decisionCallId);
  assert.equal(records.length, 4);
  assert.deepEqual(records.map((r) => r.batchIndex).sort(), [0, 1, 2, 3]);
});

test('LocalHarness falls back to interactive takeover on login wall and promotes snapshot screenshot locally', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-harness-takeover-')));
  const store = new LocalStore(join(root, 'workspace.sqlite'));
  const shots = new LocalBrowserScreenshotStore(join(root, 'shots'));
  const files = new LocalExecutions(store, () => {});
  const commands = new LocalCommands(store, files, {
    unavailable: async () => 'unsupported',
    run: async () => assert.fail('Command should not run'),
  }, () => {});
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const remoteSessionId = randomUUID();
  const remoteTurnId = randomUUID();
  const callId = randomUUID();
  const snapshotId = randomUUID();
  const targetUrl = 'https://docs.example.test/private-guide';
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

  store.update({ type: 'create-project', id: projectId, name: 'Browser', instructions: '' });
  store.update({ type: 'create-session', id: sessionId, projectId, title: 'Takeover' });

  let claimed = false;
  let submittedReceipt: Record<string, unknown> | undefined;
  let takeoverReason = '';

  const harness = new LocalHarness(
    store,
    files,
    commands,
    async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/profile') {
        return Response.json({ accountId: 'acc-1', localBrowserRead: true });
      }
      if (url.pathname === '/v1/conversations') {
        return Response.json({ id: remoteSessionId, turnId: remoteTurnId });
      }
      if (url.pathname === `/v1/conversations/${remoteSessionId}/turns/${remoteTurnId}/local-browser/${callId}/claim`) {
        claimed = true;
        return Response.json({ callId, url: targetUrl, expiresAt: new Date(Date.now() + 60_000).toISOString() });
      }
      if (url.pathname === `/v1/conversations/${remoteSessionId}/turns/${remoteTurnId}/instructions`) {
        submittedReceipt = await request.json() as Record<string, unknown>;
        return Response.json({ ok: true });
      }
      if (url.pathname === `/v1/conversations/${remoteSessionId}`) {
        if (!submittedReceipt) {
          return Response.json({
            lastEventId: '1',
            messages: [{ turnId: remoteTurnId, role: 'assistant', status: 'generating', content: '' }],
            localToolCalls: [{
              callId,
              turnId: remoteTurnId,
              name: 'local_browser_read',
              arguments: { url: targetUrl },
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }],
          });
        }
        return Response.json({
          lastEventId: '2',
          messages: [{
            id: randomUUID(),
            turnId: remoteTurnId,
            role: 'assistant',
            status: 'completed',
            content: '已读取登录后页面。',
            web: {
              sources: [{
                url: targetUrl,
                title: 'Private Guide',
                kind: 'page_body',
                captureMethod: 'desktop_browser',
                snapshotId,
              }],
            },
            executionSteps: [{
              id: 'step-browser-1',
              stepKey: 'agent-web:' + callId,
              kind: 'web_browser',
              status: 'completed',
              startedAt: '2027-01-02T15:00:00.000Z',
              finishedAt: '2027-01-02T15:00:05.000Z',
              durationMs: 5000,
              activity: {
                sources: [{
                  url: targetUrl,
                  title: 'Private Guide',
                  kind: 'page_body',
                  captureMethod: 'desktop_browser',
                  snapshotId,
                }],
              },
            }],
          }],
        });
      }
      if (url.pathname === '/v1/events') {
        return new Response(new ReadableStream({ start(controller) {
          request.signal.addEventListener('abort', () => controller.close(), { once: true });
        } }));
      }
      return Response.json({});
    },
    () => {},
    () => {},
    () => 'https://example.test',
    {
      async read() {
        throw new LocalExecutionError('BROWSER_LOGIN_REQUIRED', '需要登录');
      },
    },
    {
      async requestTakeover(req) {
        takeoverReason = req.reason;
        return {
          result: { finalUrl: targetUrl, title: 'Private Guide', text: 'Authenticated documentation content', clipped: false },
          screenshot: jpegBytes,
        };
      },
    },
    shots,
  );

  t.after(async () => {
    await harness.shutdown();
    await commands.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const attemptId = randomUUID();
  harness.start({ id: attemptId, sessionId, turnId, modelId: 'deepseek/chat', content: '打开这篇文档总结一下' }, 'https://example.test');
  await until(() => store.modelRun(attemptId)?.status === 'succeeded' ? true : undefined);

  assert.equal(claimed, true);
  assert.equal(takeoverReason, 'login_required');
  assert.equal(submittedReceipt?.status, 'succeeded');
  assert.equal('screenshot' in ((submittedReceipt?.result as Record<string, unknown>) ?? {}), false);

  const savedImage = harness.browserSnapshotImage({ sessionId, turnId, snapshotId });
  assert.ok(savedImage, 'Expected local snapshot screenshot promoted by snapshotId');
  assert.equal(savedImage.mime, 'image/jpeg');
  assert.deepEqual(Buffer.from(savedImage.bytes), jpegBytes);
});

test('LocalHarness attaches sidebar browserPage and uploads screenshot draft with deterministic idempotency key', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-harness-page-ctx-')));
  const store = new LocalStore(join(root, 'workspace.sqlite'));
  const files = new LocalExecutions(store, () => {});
  const commands = new LocalCommands(store, files, {
    unavailable: async () => 'unsupported',
    run: async () => assert.fail('Command should not run'),
  }, () => {});
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const remoteSessionId = randomUUID();
  const remoteTurnId = randomUUID();
  const uploadedAttachmentId = randomUUID();

  store.update({ type: 'create-project', id: projectId, name: 'LocalDev', instructions: '' });
  store.update({ type: 'create-session', id: sessionId, projectId, title: 'Debug' });

  let uploadKey = '';
  let uploadContentType = '';
  let postedBody: Record<string, unknown> | undefined;

  const harness = new LocalHarness(
    store,
    files,
    commands,
    async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/profile') {
        return Response.json({
          accountId: 'acc-1',
          localWorkspaceBound: true,
          localBrowserContext: true,
          localImageAttachments: true,
        });
      }
      if (url.pathname === '/v1/attachments/drafts' && request.method === 'POST') {
        uploadKey = request.headers.get('Idempotency-Key') ?? '';
        uploadContentType = request.headers.get('Content-Type') ?? '';
        return Response.json({ id: uploadedAttachmentId }, { status: 201 });
      }
      if (url.pathname === '/v1/conversations' && request.method === 'POST') {
        postedBody = await request.json() as Record<string, unknown>;
        return Response.json({ id: remoteSessionId, turnId: remoteTurnId });
      }
      if (url.pathname === `/v1/conversations/${remoteSessionId}`) {
        return Response.json({
          lastEventId: '1',
          messages: [{ id: randomUUID(), turnId: remoteTurnId, role: 'assistant', status: 'completed', content: '已定位报错。' }],
        });
      }
      return Response.json({});
    },
    () => {},
    () => {},
    () => 'https://example.test',
  );

  t.after(async () => {
    await harness.shutdown();
    await commands.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const attemptId = randomUUID();
  harness.start({
    id: attemptId,
    sessionId,
    turnId,
    modelId: 'deepseek/chat',
    content: '帮我修一下这个报错',
    browserPage: {
      url: 'http://localhost:5173/dashboard',
      title: 'Local Dashboard',
      zone: 'loopback',
      text: 'Dashboard body',
      clipped: false,
      capturedAt: '2027-01-02T15:10:00.000Z',
      consoleErrors: [{ level: 'error', message: 'TypeError: boom', source: 'App.tsx', line: 12 }],
    },
    browserScreenshot: {
      mime: 'image/jpeg',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      name: 'viewport.jpg',
    },
  }, 'https://example.test');
  await until(() => store.modelRun(attemptId)?.status === 'succeeded' ? true : undefined);

  assert.match(uploadKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(uploadContentType, /^multipart\/form-data;/i);
  assert.deepEqual(postedBody?.attachmentIds, [uploadedAttachmentId]);
  const ws = postedBody?.localWorkspace as { browserPage?: { url?: string; consoleErrors?: unknown[] } };
  assert.equal(ws?.browserPage?.url, 'http://localhost:5173/dashboard');
  assert.equal(ws?.browserPage?.consoleErrors?.length, 1);

  const view = store.view();
  const savedTurn = view.turns.find((item) => item.id === turnId);
  assert.deepEqual(savedTurn?.modelRun?.attachedBrowserPage, {
    url: 'http://localhost:5173/dashboard',
    title: 'Local Dashboard',
    zone: 'loopback',
    consoleErrorCount: 1,
    hasScreenshot: true,
  });
});
