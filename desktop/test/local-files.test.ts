import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, linkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { LocalFileAction } from '../../frontend/user/src/desktopLocal/contract';
import { LocalExecutions } from '../src/local-execution';
import { parseFileAction, prepareFile, previewArtifact, requestedTargets } from '../src/local-files';
import { defaultPermission } from '../src/local-permissions';
import { LocalStore } from '../src/local-store';

function fixture(t: TestContext, lifetime?: number) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pa-file-test-')));
  const inside = join(root, 'inside');
  const outside = join(root, 'outside');
  mkdirSync(inside);
  mkdirSync(outside);
  const file = join(root, 'workspace.sqlite');
  const store = new LocalStore(file);
  const executions = new LocalExecutions(store, () => {}, lifetime);
  t.after(() => { executions.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const projectId = randomUUID();
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const scope = { sessionId, turnId };
  store.update({ type: 'create-project', id: projectId, name: '项目', instructions: '' });
  store.setWorkspace(projectId, inside);
  store.update({ type: 'create-session', id: sessionId, projectId, title: '会话' });
  store.update({ type: 'append-turn', id: turnId, sessionId, content: '文件工具验证' });
  return {
    root, inside, outside, projectId, scope, store, executions, file,
    run: (action: LocalFileAction, id = randomUUID()) => executions.submit(scope, id, action.kind, requestedTargets(action),
      (workspace, signal) => prepareFile(workspace, parseFileAction(action), signal)),
    decide: (id: string, decision: 'allow' | 'deny' = 'allow') => executions.decide({ ...scope, id, decision }),
  };
}

test('workspace snapshots determine direct writes, and reads and service actions do not require local approval', async (t) => {
  const { inside, outside, projectId, scope, store, run } = fixture(t);
  const other = join(outside, 'source.txt');
  writeFileSync(other, 'outside');
  assert.equal(defaultPermission(store.executionScope(scope), { kind: 'command', path: inside }), 'allow');
  assert.equal(defaultPermission(store.executionScope(scope), { kind: 'command', path: outside }), 'undecided');
  for (const kind of ['network', 'model', 'skills', 'mcp'] as const) assert.equal(defaultPermission(store.executionScope(scope), { kind }), 'allow');
  store.setWorkspace(projectId, outside);

  const id = randomUUID();
  const create = { kind: 'create', path: 'example.txt', content: 'first' } as const;
  const first = await run(create, id);
  assert.equal(first.execution.state, 'succeeded');
  assert.deepEqual(first.execution.events.map((event) => event.state), ['started', 'running', 'succeeded']);
  assert.equal((await run(create, id)).repeated, true);
  const changed = await run({ kind: 'modify', path: 'example.txt', find: 'first', content: 'second' });
  const artifact = changed.execution.artifacts[0];
  assert.deepEqual(store.execution(changed.execution.id)?.change, { before: 'first', after: 'second', truncated: false });
  assert.equal(Buffer.from((await previewArtifact(artifact)).bytes).toString(), 'second');
  assert.equal((await run({ kind: 'overwrite', path: 'example.txt', content: 'third' })).execution.results[0].effect, 'written');
  await assert.rejects(previewArtifact(artifact), /已移动或原位置已被其他文件替换/);
  for (const path of ['example.txt', other, '../outside/source.txt']) {
    const result = await run({ kind: 'read', path });
    assert.equal(result.execution.state, 'succeeded');
    assert.ok(result.output && 'text' in result.output);
    assert.equal(store.execution(result.execution.id)?.results[0].effect, 'read');
    assert.equal(result.execution.artifacts[0].path, result.output.path);
  }
  const image = await run({ kind: 'create', path: 'image.png', content: 'iVBORw0KGgo=', encoding: 'base64' });
  const preview = await previewArtifact(image.execution.artifacts[0]);
  assert.equal(preview.mime, 'image/png');
  assert.equal(Buffer.from(preview.bytes).toString('base64'), 'iVBORw0KGgo=');
  const absent = await run({ kind: 'read', path: 'missing' });
  assert.equal(absent.execution.results[0].code, 'ENOENT');
  mkdirSync(join(inside, 'child'));
  writeFileSync(join(inside, 'child', 'needle.txt'), 'found');
  const search = await run({ kind: 'search', path: '.', query: 'needle' });
  assert.ok(search.output && 'entries' in search.output && search.output.entries[0].path.endsWith('needle.txt'));
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(other, 0);
    const denied = await run({ kind: 'read', path: other });
    assert.ok(['EACCES', 'EPERM'].includes(denied.execution.results[0].code!));
  }
});

test('approval is one-shot, fails safely on a changed target, and expires on cancellation and deadline', async (t) => {
  const { inside, outside, projectId, scope, store, executions, run, decide } = fixture(t, 100);
  const file = join(outside, 'created.txt');
  const create = await run({ kind: 'create', path: file, content: 'original' });
  assert.equal(create.execution.state, 'pending');
  assert.equal(existsSync(file), false);
  store.setWorkspace(projectId, outside);
  const decisions = await Promise.all([decide(create.execution.id), decide(create.execution.id)]);
  assert.equal(decisions[1].repeated, true);
  assert.equal((await decide(create.execution.id)).execution.events.filter(({ state }) => state === 'allowed').length, 1);
  assert.equal(readFileSync(file, 'utf8'), 'original');

  const pending = await run({ kind: 'modify', path: file, find: 'original', content: 'new' });
  assert.equal((await decide(pending.execution.id, 'deny')).execution.state, 'denied');
  assert.equal(readFileSync(file, 'utf8'), 'original');
  const stale = await run({ kind: 'overwrite', path: file, content: 'new' });
  writeFileSync(file, 'external change');
  const prevented = (await decide(stale.execution.id)).execution;
  assert.equal(prevented.state, 'failed');
  assert.deepEqual(prevented.events.map(({ state }) => state), ['started', 'pending', 'allowed', 'failed']);
  assert.equal(prevented.results[0].effect, 'unchanged');
  assert.equal(readFileSync(file, 'utf8'), 'external change');

  const expiring = await run({ kind: 'delete', paths: [file], recursive: false });
  await setTimeout(150);
  assert.equal((await decide(expiring.execution.id)).execution.state, 'expired');
  assert.equal(existsSync(file), true);
  const internal = join(inside, 'remove.txt');
  writeFileSync(internal, 'keep');
  const cancellable = await run({ kind: 'delete', paths: [internal, file], recursive: false });
  executions.cancelTurn(scope);
  assert.equal((await decide(cancellable.execution.id)).execution.state, 'expired');
  await assert.rejects(run({ kind: 'read', path: internal }), /本轮已取消/);
  assert.equal(existsSync(internal), true);
  assert.equal(existsSync(file), true);
  assert.throws(() => executions.decide({ ...scope, turnId: randomUUID(), id: cancellable.execution.id, decision: 'allow' }), /不属于当前会话轮次/);
});

test('approval follows write destinations but deleting a symlink removes only the link', { skip: process.platform === 'win32' }, async (t) => {
  const { inside, outside, run, decide } = fixture(t);
  const file = join(outside, 'source');
  const link = join(inside, 'link');
  mkdirSync(join(outside, 'directory'));
  symlinkSync(join(outside, 'directory'), join(inside, 'shortcut'));
  writeFileSync(file, 'outside');
  symlinkSync(file, link);
  const traverse = await run({ kind: 'overwrite', path: 'shortcut/../source', content: 'expected outside' });
  assert.equal(traverse.execution.state, 'pending');
  assert.equal(traverse.execution.targets[0].path, file);
  assert.equal((await decide(traverse.execution.id, 'deny')).execution.state, 'denied');
  const write = await run({ kind: 'overwrite', path: link, content: 'new' });
  assert.equal(write.execution.state, 'pending');
  assert.equal(write.execution.targets[0].path, file);
  assert.equal(readFileSync(file, 'utf8'), 'outside');
  assert.equal((await decide(write.execution.id)).execution.state, 'succeeded');
  assert.equal(readFileSync(link, 'utf8'), 'new');
  const deletion = await run({ kind: 'delete', paths: [link], recursive: true });
  assert.equal(deletion.execution.targets[0].path, link);
  assert.equal((await decide(deletion.execution.id)).execution.state, 'succeeded');
  assert.equal(existsSync(link), false);
  assert.equal(readFileSync(file, 'utf8'), 'new');

  const hardlink = join(inside, 'hardlink');
  linkSync(file, hardlink);
  const replacement = await run({ kind: 'overwrite', path: hardlink, content: 'only inside' });
  assert.equal(replacement.execution.state, 'succeeded');
  assert.equal(readFileSync(hardlink, 'utf8'), 'only inside');
  assert.equal(readFileSync(file, 'utf8'), 'new');
});

test('deleting a changed tree invalidates approval; a partial batch preserves each actual result', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async (t) => {
  const { inside, outside, run, decide } = fixture(t);
  const normal = join(inside, 'normal');
  const blocked = join(outside, 'blocked');
  const folder = join(blocked, 'folder');
  const child = join(folder, 'child');
  mkdirSync(folder, { recursive: true });
  writeFileSync(normal, 'normal');
  writeFileSync(child, 'child');
  const first = await run({ kind: 'delete', paths: [normal, folder], recursive: true });
  writeFileSync(join(folder, 'added'), 'other');
  assert.equal((await decide(first.execution.id)).execution.state, 'failed');
  assert.equal(existsSync(normal), true);
  chmodSync(blocked, 0o500);
  try {
    const batch = await run({ kind: 'delete', paths: [normal, folder], recursive: true });
    assert.equal(batch.execution.state, 'pending');
    assert.match(batch.execution.targets[1].effect, /3 项/);
    const result = await decide(batch.execution.id);
    assert.deepEqual(result.execution.results.map(({ effect, completed }) => [effect, completed]), [['deleted', 1], ['partial', 2]]);
    assert.equal(existsSync(normal), false);
    assert.equal(existsSync(child), false);
    assert.equal(existsSync(folder), true);
  } finally {
    chmodSync(blocked, 0o700);
  }
});

test('a replaced workspace loses implicit write permission and an application restart invalidates pending approval', async (t) => {
  const { root, inside, outside, file, store, executions, scope, run } = fixture(t);
  const old = join(root, 'moved');
  renameSync(inside, old);
  mkdirSync(inside);
  const replacement = await run({ kind: 'create', path: join(inside, 'different.txt'), content: 'new' });
  assert.equal(replacement.execution.state, 'pending');
  assert.equal(existsSync(join(old, 'different.txt')), false);
  const pending = await run({ kind: 'create', path: join(outside, 'after-restart.txt'), content: 'new' });
  executions.close();
  const reopenedStore = new LocalStore(file);
  const reopened = new LocalExecutions(reopenedStore, () => {});
  try {
    const late = await reopened.decide({ ...scope, id: pending.execution.id, decision: 'allow' });
    assert.equal(late.execution.state, 'expired');
    assert.equal(store.execution(replacement.execution.id)?.state, 'expired');
    assert.equal(existsSync(join(outside, 'after-restart.txt')), false);
  } finally {
    reopened.close();
    reopenedStore.close();
  }
});

test('version 1 histories remain readable and cannot grant implicit access to an unverified old directory', async (t) => {
  const { inside, scope, file } = fixture(t);
  const legacyDb = new DatabaseSync(file);
  legacyDb.exec(`
    DROP TABLE harness_steps;
    DROP TABLE harness_sessions;
    DROP TABLE harness_device;

    DROP TABLE local_model_runs;
    DROP TABLE local_executions;
    ALTER TABLE turns DROP COLUMN cancelled;
    ALTER TABLE turns DROP COLUMN workspace_identity;
    PRAGMA user_version = 1;
  `);
  legacyDb.close();
  const reopened = new LocalStore(file);
  try {
    assert.equal(reopened.view().turns[0].messages[0].content, '文件工具验证');
    const workspace = reopened.executionScope(scope);
    assert.equal(workspace.path, inside);
    assert.equal(defaultPermission(workspace, { kind: 'write', path: join(inside, 'file') }), 'ask');
  } finally {
    reopened.close();
  }
});

test('an interrupted allowed write reports an unknown result on restart and never replays', async (t) => {
  const { scope, file, outside, executions } = fixture(t);
  const id = randomUUID();
  const target = join(outside, 'interrupted.txt');
  let finish!: () => void;
  const disconnect = new Promise<void>((resolve) => { finish = resolve; });
  await executions.submit(scope, id, 'create', [{ path: target, effect: '新建文件' }], async () => ({
    effects: [{ kind: 'write', path: target }],
    targets: [{ path: target, effect: '新建文件' }],
    validate() {},
    async execute() { writeFileSync(target, 'some bytes are already visible'); await disconnect; return {}; },
  }));
  const first = executions.decide({ ...scope, id, decision: 'allow' });
  executions.close();
  finish();
  await first;
  const reopenedStore = new LocalStore(file);
  const reopened = new LocalExecutions(reopenedStore, () => {});
  try {
    const duplicate = await reopened.decide({ ...scope, id, decision: 'allow' });
    assert.equal(duplicate.repeated, true);
    assert.equal(duplicate.execution.state, 'interrupted');
    assert.equal(duplicate.execution.results[0].effect, 'unknown');
    assert.equal(readFileSync(target, 'utf8'), 'some bytes are already visible');
  } finally {
    reopened.close();
    reopenedStore.close();
  }
});
