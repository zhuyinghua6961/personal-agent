import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import type { CommandSpec, LocalExecution } from '../../frontend/user/src/desktopLocal/contract';
import { describeCommand, type CommandRunner } from '../src/local-command-process';
import { LocalCommands } from '../src/local-commands';
import { LocalExecutions } from '../src/local-execution';
import { prepareCommandSave } from '../src/local-files';
import { LocalStore } from '../src/local-store';

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-command-test-')));
  const file = join(root, 'workspace.sqlite');
  const projectId = randomUUID();
  const scope = { sessionId: randomUUID(), turnId: randomUUID() };
  let store = new LocalStore(file);
  let files = new LocalExecutions(store, () => {});
  let runs = 0;
  const fakeRunner: Pick<CommandRunner, 'run' | 'unavailable'> = {
    unavailable: async () => undefined,
    async run(workspace, spec, _signal, update) {
      runs++;
      const record = { ...describeCommand(spec, workspace.path!), stdout: 'output', startedAt: new Date().toISOString() };
      update(record);
      return { ...record, exitCode: 0, end: 'exited' };
    },
  };
  let commands = new LocalCommands(store, files, fakeRunner, () => {});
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
    retry: (previousId: string) => commands.start({ ...scope, id: randomUUID(), previousId }),
    reopen() {
      files.close();
      store.close();
      store = new LocalStore(file);
      files = new LocalExecutions(store, () => {});
      commands = new LocalCommands(store, files, fakeRunner, () => {});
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
