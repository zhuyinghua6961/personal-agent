import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { CommandSpec, LocalExecution } from '../../frontend/user/src/desktopLocal/contract';
import { CommandRunner, describeCommand } from '../src/local-command-process';
import { LocalCommands, parseCommandSpec } from '../src/local-commands';
import { LocalExecutions } from '../src/local-execution';
import { prepareCommandSave } from '../src/local-files';
import { BASH_OUTPUT_LIMIT, COMMAND_OUTPUT_LIMIT, visibleExecution } from '../src/local-history';
import { LocalStore } from '../src/local-store';

function fixture(t: TestContext, run?: CommandRunner['run'], notify: (record: LocalExecution) => void = () => {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-command-test-')));
  const file = join(root, 'workspace.sqlite');
  const projectId = randomUUID();
  const scope = { sessionId: randomUUID(), turnId: randomUUID() };
  let store = new LocalStore(file);
  let files = new LocalExecutions(store, () => {});
  let runs = 0;
  const fakeRunner: Pick<CommandRunner, 'run' | 'unavailable' | 'bashUnavailable'> = {
    unavailable: async () => undefined,
    bashUnavailable: async () => undefined,
    async run(workspace, spec, signal, update, deadline) {
      runs++;
      if (run) return run(workspace, spec, signal, update, deadline);
      const record = { ...describeCommand(spec, workspace.path!), stdout: 'output', startedAt: new Date().toISOString() };
      update(record);
      return { ...record, exitCode: 0, end: 'exited' };
    },
  };
  let commands = new LocalCommands(store, files, fakeRunner, notify);
  store.update({ type: 'create-project', id: projectId, name: '项目', instructions: '' });
  store.setWorkspace(projectId, root);
  store.update({ type: 'create-session', id: scope.sessionId, title: '会话', projectId });
  store.update({ type: 'append-turn', id: scope.turnId, sessionId: scope.sessionId, content: '命令验证' });
  t.after(async () => {
    await commands.shutdown();
    files.close();
    store.close();
    rmSync(root, { force: true, recursive: true });
  });
  return {
    scope, root, get files() { return files; }, get store() { return store; }, get runs() { return runs; },
    start: (spec: CommandSpec, id = randomUUID()) => commands.start({ ...scope, id, spec }),
    settled: (record: LocalExecution) => commands.settled(record),
    retry: (previousId: string) => commands.start({ ...scope, id: randomUUID(), previousId }),
    reopen() {
      files.close();
      store.close();
      store = new LocalStore(file);
      files = new LocalExecutions(store, () => {});
      commands = new LocalCommands(store, files, fakeRunner, notify);
    },
    stop() {
      files.cancelTurn(scope);
      commands.invalidateInactive();
    },
    async state(id: string, expected: LocalExecution['state']) {
      for (let i = 0; i < 20; i++) {
        const execution = store.execution(id);
        if (execution?.state === expected) return execution;
        await setImmediate();
      }
      assert.fail(`Expected ${expected}, found ${store.execution(id)?.state}`);
    },
  };
}

test('native date uses a fixed executable and accepts no file effects', async (t) => {
  const f = fixture(t);
  const spec = parseCommandSpec({ tool: 'date', input: '.' });
  const started = await f.start(spec);
  const done = await f.state(started.id, 'succeeded');
  assert.equal(done.command?.process.executable, '/bin/date');
  assert.deepEqual(done.command?.process.args, []);
  assert.equal(done.command?.process.inputPath, undefined);
  for (const args of [{ input: '-u' }, { deletePath: 'file' }, { save: { kind: 'create', path: 'file' } }, { query: 'unexpected' }]) {
    assert.throws(() => parseCommandSpec({ tool: 'date', input: '.', ...args }), { code: 'INVALID' });
  }
});

test('duplicate command submissions and denied deletion preserve the completed write on retry', async (t) => {
  const f = fixture(t);
  const toDelete = join(f.root, 'remove');
  writeFileSync(toDelete, 'old');
  const spec: CommandSpec = { tool: 'read', input: 'source', save: { kind: 'create', path: 'output' }, deletePath: 'remove' };
  const id = randomUUID();
  const [one, two] = await Promise.all([f.start(spec, id), f.start(spec, id)]);
  assert.equal(one.id, two.id);
  const pending = await f.state(id, 'pending');
  const firstApproval = pending.command!.steps.delete!;
  const published = statSync(join(f.root, 'output')).ino;
  await f.files.decide({ ...f.scope, id: firstApproval, decision: 'deny' });
  await f.state(id, 'denied');
  const next = await f.retry(id);
  const waiting = await f.state(next.id, 'pending');
  assert.notEqual(waiting.command!.steps.delete, firstApproval);
  assert.equal(waiting.command!.processFromAttemptId, id);
  assert.equal(f.runs, 1);
  assert.equal(statSync(join(f.root, 'output')).ino, published);
  assert.equal(readFileSync(toDelete, 'utf8'), 'old');

  f.stop();
  f.stop();
  await f.state(next.id, 'cancelled');
  assert.equal((await f.files.decide({ ...f.scope, id: waiting.command!.steps.delete!, decision: 'allow' })).execution.state, 'expired');
  assert.equal(readFileSync(toDelete, 'utf8'), 'old');
});

for (const externalChange of [false, true]) {
  test(`recovery checks an interrupted publish before retry (external change: ${externalChange})`, async (t) => {
    const f = fixture(t);
    const workspace = f.store.executionScope(f.scope);
    const id = randomUUID();
    const file = randomUUID();
    const path = join(f.root, 'output');
    const action = { kind: 'create', path } as const;
    const plan = prepareCommandSave(workspace, action, () => 'published');
    const spec = { tool: 'read', input: 'source', save: action } as const;
    f.store.saveExecution({ ...f.scope, id, kind: 'command', attemptId: id, stepId: 'command',
      state: 'running', events: [], artifacts: [], results: [], targets: [],
      command: { spec, steps: { save: file }, process: { ...describeCommand(spec, f.root), stdout: 'published', exitCode: 0, end: 'exited' } } });
    const step: LocalExecution = { ...f.scope, id: file, kind: 'create', attemptId: id, stepId: 'save', state: 'allowed',
      events: [], artifacts: [], results: [], targets: plan.targets, checkpoint: plan.checkpoint };
    await plan.execute(new AbortController().signal, (checkpoint) => f.store.saveExecution({ ...step, checkpoint }));
    assert.equal(readFileSync(path, 'utf8'), 'published');
    const inode = statSync(path).ino;
    if (externalChange) writeFileSync(path, 'user edit after publish');

    f.reopen();
    await f.state(id, 'interrupted');
    assert.equal(f.store.execution(file)?.results[0].effect, 'unknown');
    const retry = await f.retry(id);
    const settled = await f.state(retry.id, externalChange ? 'failed' : 'succeeded');
    assert.equal(f.runs, 0);
    assert.equal(statSync(path).ino, inode);
    assert.equal(readFileSync(path, 'utf8'), externalChange ? 'user edit after publish' : 'published');
    if (externalChange) assert.match(settled.events.at(-1)!.message!, /无法确认/);
    else assert.equal(settled.results[0].effect, 'written');
  });
}

test('live command snapshots and persisted history mask split secrets and retain terminal state at the output limit', async (t) => {
  const token = 'sk-fixtureTerminalCredential012345';
  const password = 'fixtureSecret123';
  const updates: LocalExecution[] = [];
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture(t, async (workspace, spec, _signal, update) => {
    let process = { ...describeCommand(spec, workspace.path!), startedAt: new Date().toISOString(),
      stdout: 'ready\nAPI_KEY=sk-fixture', stderr: 'stderr\nAuthorization: Bearer sk-fixture' };
    update(process);
    await wait;
    process = { ...process, stdout: 'ready\nAPI_KEY=' + token + '\n' + 'a'.repeat(COMMAND_OUTPUT_LIMIT),
      stderr: 'stderr\nAuthorization: Bearer ' + token + '\n', stdoutTruncated: true };
    update(process);
    return { ...process, end: 'nonzero', exitCode: 1, finishedAt: new Date().toISOString(), durationMs: 10 };
  }, ({ id }) => {
    const record = f.store.execution(id);
    if (record) updates.push(visibleExecution(record));
  });
  try {
    const command = await f.start({ tool: 'match', input: 'source', query: '--password ' + password });
    const running = await f.state(command.id, 'running');
    assert.equal(running.command!.process.stdout, 'ready\n');
    assert.equal(running.command!.process.stderr, 'stderr\n');
    release();
    const failed = await f.state(command.id, 'failed');
    assert.equal(failed.command!.process.exitCode, 1);
    assert.equal(failed.command!.process.durationMs, 10);
    assert.equal(failed.command!.process.stdoutTruncated, true);
    assert.ok(Buffer.byteLength(failed.command!.process.stdout) <= COMMAND_OUTPUT_LIMIT);
    assert.match(failed.command!.process.stderr, /脱敏/);
    assert.ok(updates.some(({ state }) => state === 'running'));
    assert.doesNotMatch(JSON.stringify(updates), /sk-fixture|fixtureSecret123/);
    f.reopen();
    const reopened = f.store.execution(command.id)!;
    assert.deepEqual(reopened.command?.process, failed.command?.process);
    assert.equal(reopened.command!.specRedacted, true);
    await assert.rejects(f.retry(command.id), /已脱敏/);
    const disk = readFileSync(join(f.root, 'workspace.sqlite'));
    assert.ok(!disk.includes(token) && !disk.includes(password));
  } finally {
    release();
  }
});

test('readonly bash specs validate cwd/command, run 6 calls through the 4-slot FIFO queue, and throttle noisy updates', async (t) => {
  assert.deepEqual(parseCommandSpec({ tool: 'bash_readonly', input: './sub/', command: 'ls -la', label: '列出子目录' }), {
    tool: 'bash_readonly',
    input: 'sub',
    command: 'ls -la',
    label: '列出子目录',
  });
  for (const bad of [
    { tool: 'bash_readonly', input: '.', command: '' },
    { tool: 'bash_readonly', input: '../outside', command: 'pwd' },
    { tool: 'bash_readonly', input: '/etc', command: 'pwd' },
    { tool: 'bash_readonly', input: '.', command: 'echo hi', save: { kind: 'create', path: 'out.txt' } },
    { tool: 'bash_readonly', input: '.', command: 'echo hi', deletePath: 'a.txt' },
  ]) {
    assert.throws(() => parseCommandSpec(bad), { code: 'INVALID' });
  }

  let current = 0;
  let peak = 0;
  let notifications = 0;
  const f = fixture(t, async (workspace, spec, _signal, update) => {
    current++;
    peak = Math.max(peak, current);
    const base = { ...describeCommand(spec, workspace.path!), startedAt: new Date().toISOString() };
    update({ ...base, stdout: 'start\n' });
    // Emit 25 rapid chunks within a few ms; throttling must coalesce persistence/notifications.
    for (let i = 0; i < 25; i++) {
      update({ ...base, stdout: 'start\n' + `line-${i}\n` });
    }
    await delay(60);
    current--;
    return { ...base, stdout: 'done:' + spec.command + '\n', exitCode: 0, end: 'exited', finishedAt: new Date().toISOString(), durationMs: 60 };
  }, () => { notifications++; });

  const started = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    f.start({ tool: 'bash_readonly', input: '.', command: `echo item-${i}`, label: `任务 ${i}` }),
  ));
  const settled = await Promise.all(started.map((exec) => f.settled(exec)));
  assert.equal(settled.length, 6);
  assert.ok(settled.every((item) => item.state === 'succeeded'));
  assert.equal(peak, 4, `expected concurrency capped at 4, observed peak=${peak}`);
  assert.ok(notifications < 45, `expected throttled notifications (<45), observed ${notifications}`);
});

test('real macOS local-command-helper enforces read-only bash sandbox, credential denial, parallel execution, and userData isolation', { skip: process.platform !== 'darwin' }, async (t) => {
  const helper = resolve(__dirname, '..', '..', 'dist', 'local-command-helper');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-real-bash-')));
  const ws = join(root, 'workspace');
  const sub = join(ws, 'sub');
  const userData = join(root, 'userdata');
  mkdirSync(sub, { recursive: true });
  mkdirSync(userData, { recursive: true });
  writeFileSync(join(sub, 'data.txt'), 'alpha\nbeta\ngamma\n');
  writeFileSync(join(ws, '.env'), 'API_SECRET=real-secret-do-not-leak\n');
  writeFileSync(join(userData, 'workspace.sqlite'), 'internal-desktop-db');

  const store = new LocalStore(join(root, 'test.sqlite'));
  const files = new LocalExecutions(store, () => {});
  const runner = new CommandRunner(helper, false, undefined, userData);
  const commands = new LocalCommands(store, files, runner, () => {});
  const projectId = randomUUID();
  const scope = { sessionId: randomUUID(), turnId: randomUUID() };
  store.update({ type: 'create-project', id: projectId, name: 'RealBash', instructions: '' });
  store.setWorkspace(projectId, ws);
  store.update({ type: 'create-session', id: scope.sessionId, title: 'RealBash', projectId });
  store.update({ type: 'append-turn', id: scope.turnId, sessionId: scope.sessionId, content: '并行 bash 验证' });

  t.after(async () => {
    await commands.shutdown();
    files.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const cap = await commands.capability(scope, false);
  assert.equal(cap.available, true);
  assert.equal(cap.bashReadonly, true);

  // Run 4 real bash processes in parallel: 2 sleeps + 1 pipeline in subdir + 1 blocked credential read.
  const t0 = performance.now();
  const runs = await Promise.all([
    commands.start({ ...scope, id: randomUUID(), spec: { tool: 'bash_readonly', input: '.', command: '/bin/sleep 0.35 && echo s1' } }),
    commands.start({ ...scope, id: randomUUID(), spec: { tool: 'bash_readonly', input: '.', command: '/bin/sleep 0.35 && echo s2' } }),
    commands.start({ ...scope, id: randomUUID(), spec: { tool: 'bash_readonly', input: 'sub', command: 'cat data.txt | /usr/bin/wc -l' } }),
    commands.start({ ...scope, id: randomUUID(), spec: { tool: 'bash_readonly', input: '.', command: `cat .env; cat "${join(userData, 'workspace.sqlite')}"` } }),
  ]);
  const settled = await Promise.all(runs.map((r) => commands.settled(r)));
  const elapsed = performance.now() - t0;

  assert.equal(settled[0].state, 'succeeded');
  assert.equal(settled[0].command?.process.stdout.trim(), 's1');
  assert.equal(settled[1].state, 'succeeded');
  assert.equal(settled[1].command?.process.stdout.trim(), 's2');
  assert.ok(elapsed < 1200, `expected parallel execution (<1200ms), took ${Math.round(elapsed)}ms`);
  assert.equal(settled[2].state, 'succeeded');
  assert.equal(settled[2].command?.process.stdout.trim(), '3');
  assert.equal(settled[3].state, 'failed');
  assert.doesNotMatch(settled[3].command?.process.stdout ?? '', /real-secret-do-not-leak|internal-desktop-db/);

  // Verify bash output supports > 64 KiB up to BASH_OUTPUT_LIMIT (256 KiB).
  const big = await commands.settled(await commands.start({
    ...scope,
    id: randomUUID(),
    spec: { tool: 'bash_readonly', input: '.', command: "python3 -c \"print('A' * 100000)\"" },
  }));
  assert.equal(big.state, 'succeeded');
  assert.ok(Buffer.byteLength(big.command!.process.stdout) >= 100_000);
  assert.ok(Buffer.byteLength(big.command!.process.stdout) <= BASH_OUTPUT_LIMIT);
});
