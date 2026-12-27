import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { LocalStore } from '../src/local-store';
import { inspectWorkspace, resolveWorkspace } from '../src/local-workspace';

test('local projects and sessions resume with isolated histories and immutable turn context', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'personal-agent-local-'));
  const file = join(root, 'local', 'workspace.sqlite');
  const before = join(root, 'before');
  const after = join(root, 'after');
  mkdirSync(before);
  mkdirSync(after);
  writeFileSync(join(before, 'source.txt'), 'original file');
  let store = new LocalStore(file);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const projectId = randomUUID();
  const otherProject = randomUUID();
  const firstSession = randomUUID();
  const secondSession = randomUUID();
  const otherSession = randomUUID();
  const firstTurn = randomUUID();
  const secondTurn = randomUUID();
  const noWorkspaceTurn = randomUUID();

  assert.deepEqual(store.view(), { projects: [], projectId: null, sessionId: null, turns: [] });
  store.update({ type: 'create-project', id: projectId, name: '项目一', instructions: '旧项目指令' });
  store.update({ type: 'create-project', id: otherProject, name: '项目二', instructions: '其他项目指令' });
  store.update({ type: 'create-session', id: otherSession, projectId: otherProject, title: '第三条会话' });
  store.update({ type: 'append-turn', id: randomUUID(), sessionId: otherSession, content: '项目二历史' });

  store.update({ type: 'create-session', id: firstSession, projectId, title: '第一条会话' });
  const previousPath = await resolveWorkspace(before);
  store.setWorkspace(projectId, previousPath);
  const append = { type: 'append-turn', id: firstTurn, sessionId: firstSession, content: '项目一会话一历史' };
  const first = store.update(append).turns[0];
  assert.equal(store.update(append).turns[0].messages[0].id, first.messages[0].id);
  assert.throws(() => store.update({ ...append, content: '不同消息' }), /轮次标识已被占用/);
  store.update({ type: 'edit-project', id: projectId, name: '新项目名称', instructions: '新项目指令' });
  const currentPath = await resolveWorkspace(after);
  store.setWorkspace(projectId, currentPath);
  store.update({ ...append, id: secondTurn, content: '更换后历史' });
  store.update({ type: 'unbind-workspace', id: projectId });
  store.update({ ...append, id: noWorkspaceTurn, content: '解绑后历史' });

  assert.equal(store.readContext(firstSession, firstTurn).instructions, '旧项目指令');
  assert.equal(store.readContext(firstSession, firstTurn).workspacePath, previousPath);
  assert.equal(store.readContext(firstSession, firstTurn).turns.length, 1);
  assert.equal(store.readContext(firstSession, secondTurn).instructions, '新项目指令');
  assert.equal(store.readContext(firstSession, secondTurn).workspacePath, currentPath);
  assert.equal(store.readContext(firstSession, noWorkspaceTurn).workspacePath, null);
  assert.throws(() => store.readContext(otherSession, firstTurn), /不属于当前会话/);

  store.update({ type: 'create-session', id: secondSession, projectId, title: '第二条会话' });
  store.update({ type: 'append-turn', id: randomUUID(), sessionId: secondSession, content: '项目一会话二历史' });
  store.update({ type: 'rename-session', id: firstSession, title: '会话一新名称' });
  assert.equal(store.update({ type: 'select-project', id: otherProject }).sessionId, otherSession);
  assert.equal(store.update({ type: 'select-project', id: projectId }).sessionId, secondSession);

  let state = store.update({ type: 'archive-session', id: firstSession });
  assert.equal(state.sessionId, secondSession);
  assert.equal(state.projects[0].sessions.find((session) => session.id === firstSession)?.archived, true);
  assert.throws(() => store.update({ ...append, id: randomUUID() }), /先恢复会话/);
  state = store.update({ type: 'restore-session', id: firstSession });
  assert.equal(state.turns.length, 3);
  assert.equal(state.projects[0].sessions[0].title, '会话一新名称');
  state = store.update({ type: 'archive-project', id: projectId });
  assert.equal(state.projectId, null);
  assert.equal(state.projects[0].archived, true);
  assert.throws(() => store.update({ type: 'select-session', id: secondSession }), /先恢复项目/);
  state = store.update({ type: 'restore-project', id: projectId });
  assert.equal(state.sessionId, firstSession);
  assert.equal(state.turns[0].messages[0].content, '项目一会话一历史');
  assert.equal(await inspectWorkspace(previousPath), 'ready');

  store.close();
  store = new LocalStore(file);
  state = store.view();
  assert.equal(state.projectId, projectId);
  assert.equal(state.sessionId, firstSession);
  assert.equal(state.projects[0].name, '新项目名称');
  assert.deepEqual(state.turns.map((turn) => turn.workspacePath), [previousPath, currentPath, null]);
  assert.equal(state.turns[0].messages[0].id, first.messages[0].id);
  state = store.update({ ...append, id: randomUUID(), content: '重启后续接' });
  assert.equal(state.turns.length, 4);
  assert.equal(store.readContext(secondSession).turns[0].messages[0].content, '项目一会话二历史');
  assert.equal(store.readContext(otherSession).turns[0].messages[0].content, '项目二历史');
});

test('workspace inspection distinguishes missing, non-directory, access denied, and unbound paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'personal-agent-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = join(root, 'original');
  const moved = join(root, 'moved');
  mkdirSync(original);
  renameSync(original, moved);
  assert.equal(await inspectWorkspace(null), 'unbound');
  assert.equal(await inspectWorkspace(original), 'missing');
  await assert.rejects(resolveWorkspace(original), /目录不存在或已移动/);
  writeFileSync(original, 'a regular file');
  assert.equal(await inspectWorkspace(original), 'not-directory');
  await assert.rejects(resolveWorkspace(original), /该路径已不是一个目录/);
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(moved, 0o000);
    try {
      assert.equal(await inspectWorkspace(moved), 'permission-denied');
    } finally {
      chmodSync(moved, 0o700);
    }
  }
  assert.equal(await inspectWorkspace(await resolveWorkspace(moved)), 'ready');
});

test('an interrupted message write rolls back the turn and the same request can retry', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'personal-agent-write-'));
  const file = join(root, 'workspace.sqlite');
  const store = new LocalStore(file);
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const projectId = randomUUID();
  const sessionId = randomUUID();
  store.update({ type: 'create-project', id: projectId, name: '项目', instructions: '' });
  store.update({ type: 'create-session', id: sessionId, projectId, title: '会话' });
  const action = { type: 'append-turn', id: randomUUID(), sessionId, content: '保留的输入' };
  db.exec("CREATE TRIGGER fail_message BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END");
  assert.throws(() => store.update(action), /simulated write failure/);
  assert.deepEqual(store.view().turns, []);
  db.exec('DROP TRIGGER fail_message');
  assert.equal(store.update(action).turns[0].messages[0].content, action.content);
});

test('openWorkspace creates, deduplicates, and auto-restores archived workspaces in one step', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'personal-agent-open-ws-'));
  const file = join(root, 'workspace.sqlite');
  const dirA = join(root, 'resume-folder');
  const dirB = join(root, 'code-repo');
  mkdirSync(dirA);
  mkdirSync(dirB);
  const store = new LocalStore(file);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

  const resolvedA = await resolveWorkspace(dirA);
  const resolvedB = await resolveWorkspace(dirB);

  const v1 = store.openWorkspace(resolvedA);
  assert.equal(v1.projects.length, 1);
  assert.equal(v1.projects[0].name, 'resume-folder');
  assert.equal(v1.projects[0].workspacePath, resolvedA);
  assert.ok(v1.sessionId);
  const sessionA = v1.sessionId!;
  store.update({ type: 'append-turn', id: randomUUID(), sessionId: sessionA, content: '保留这段历史' });

  // Opening another folder switches cleanly and creates its own workspace + initial session.
  const v2 = store.openWorkspace(resolvedB);
  assert.equal(v2.projects.length, 2);
  assert.equal(v2.projects.find((p) => p.id === v2.projectId)?.name, 'code-repo');
  assert.notEqual(v2.projectId, v1.projectId);

  // Re-opening folder A selects existing active workspace without creating a duplicate.
  const v3 = store.openWorkspace(resolvedA);
  assert.equal(v3.projects.length, 2);
  assert.equal(v3.projectId, v1.projectId);
  assert.equal(v3.sessionId, sessionA);
  assert.equal(v3.turns.length, 1);

  // Archiving workspace A and re-opening folder A restores and selects it automatically.
  store.update({ type: 'archive-project', id: v1.projectId! });
  assert.equal(store.view().projects.find((p) => p.id === v1.projectId)?.archived, true);
  const v4 = store.openWorkspace(resolvedA);
  assert.equal(v4.projects.length, 2);
  assert.equal(v4.projectId, v1.projectId);
  assert.equal(v4.projects.find((p) => p.id === v1.projectId)?.archived, false);
  assert.equal(v4.sessionId, sessionA);
  assert.equal(v4.turns[0].messages[0].content, '保留这段历史');

  // If all sessions in an archived workspace were archived too, re-opening creates a fresh active session.
  store.update({ type: 'archive-session', id: sessionA });
  store.update({ type: 'archive-project', id: v1.projectId! });
  const v5 = store.openWorkspace(resolvedA);
  assert.equal(v5.projectId, v1.projectId);
  assert.ok(v5.sessionId && v5.sessionId !== sessionA);
});
