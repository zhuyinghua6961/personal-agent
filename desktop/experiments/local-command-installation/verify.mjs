import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { LocalStore } = require(resolve('desktop/dist/local-store.js'));
const app = process.argv[2];
assert.ok(app?.endsWith('.app'), 'Pass the installed app path');
const dir = realpathSync(mkdtempSync('/tmp/pa-b4-acceptance.'));
const profile = join(dir, 'profile');
const inside = join(dir, 'workspace');
const outside = join(dir, 'outside');
const moved = join(dir, 'rebound');
for (const item of [profile, inside, outside, moved]) mkdirSync(item);
writeFileSync(join(profile, 'config.json'), JSON.stringify({ localMode: true, windowBounds: { width: 760, height: 720 } }));
const source = join(outside, 'source.txt');
writeFileSync(source, 'workbench\n');
const projectId = randomUUID();
const sessionId = randomUUID();
const scope = { sessionId, turnId: randomUUID() };
const approvalScope = { sessionId, turnId: randomUUID() };
const stopScope = { sessionId, turnId: randomUUID() };
const crashScope = { sessionId, turnId: randomUUID() };
const invalidScope = { sessionId, turnId: randomUUID() };
const unboundScope = { sessionId, turnId: randomUUID() };
const db = new LocalStore(join(profile, 'local/workspace.sqlite'));
db.update({ type: 'create-project', id: projectId, name: '安装包验收', instructions: '' });
db.setWorkspace(projectId, inside);
db.update({ type: 'create-session', id: sessionId, projectId, title: '命令执行' });
for (const [index, turn] of [scope, approvalScope, stopScope, crashScope, invalidScope].entries()) {
  db.update({ type: 'append-turn', id: turn.turnId, sessionId, content: '验收轮次 ' + (index + 1) });
}
db.setWorkspace(projectId, null);
db.update({ type: 'append-turn', id: unboundScope.turnId, sessionId, content: '无工作区' });
db.setWorkspace(projectId, moved);
db.close();

const port = await new Promise((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => resolve(address.port));
  });
});
let browser;
let socket;
let nextId = 0;
const inflight = new Map();
const log = (name, details = {}) => console.log(JSON.stringify({ name, ...details }));
function call(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    inflight.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
  return response.result.value;
}
async function poll(fn, label, seconds = 8) {
  const end = Date.now() + seconds * 1000;
  do {
    const result = await fn();
    if (result) return result;
    await delay(50);
  } while (Date.now() < end);
  throw new Error('Timed out: ' + label);
}
async function start() {
  browser = spawn(join(app, 'Contents/MacOS/Personal Agent'), ['--user-data-dir=' + profile,
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, '--use-mock-keychain'],
  { stdio: 'ignore' });
  const page = await poll(async () => {
    if (browser.exitCode !== null || browser.signalCode !== null) throw new Error('App exited during startup: ' + (browser.exitCode ?? browser.signalCode));
    try {
      return (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json())
        .find(({ url }) => url === 'app://personal-agent/desktop/local');
    } catch {}
  }, 'local app page');
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    if (!id) return;
    const entry = inflight.get(id);
    inflight.delete(id);
    if (error) entry.reject(error); else entry.resolve(result);
  });
  await poll(() => evaluate('document.querySelectorAll(".local-turn").length === 6'), 'turns');
  assert.equal(await evaluate('typeof require'), 'undefined');
}
async function quit(signal = 'SIGKILL') {
  socket?.close();
  if (browser.exitCode === null && browser.signalCode === null) {
    const done = new Promise((resolve) => browser.once('exit', resolve));
    browser.kill(signal);
    let limit;
    try {
      await Promise.race([done, new Promise((_, reject) => {
        limit = setTimeout(() => reject(new Error('App did not exit on ' + signal)), 8000);
      })]);
    } finally {
      clearTimeout(limit);
    }
  }
  browser = undefined;
}
async function ipc(method, input) {
  return evaluate('window.personalAgentLocal.' + method + '(' + JSON.stringify(input) + ')');
}
async function result(method, input) {
  const reply = await ipc(method, input);
  assert.ok(reply.ok, JSON.stringify(reply));
  return reply.value;
}
const records = () => result('executions', sessionId);
const find = async (id) => (await records()).find((item) => item.id === id);
const state = (id, wanted, seconds) => poll(async () => {
  const record = await find(id);
  return record?.state === wanted && record;
}, wanted + ' ' + id, seconds);
const run = async (turn, spec) => (await result('runCommand', { ...turn, id: randomUUID(), spec })).id;
const retry = async (turn, previousId) => (await result('retryCommand', { ...turn, previousId, id: randomUUID() })).id;
async function pending(id, step) {
  const parent = await state(id, 'pending');
  const record = await state(parent.command.steps[step], 'pending');
  assert.equal(record.attemptId, id);
  assert.equal(record.stepId, step);
  return record;
}
async function decide(record, decision) {
  return result('decideFile', { id: record.id, sessionId, turnId: record.turnId, decision });
}
function children(pid) {
  try {
    return execFileSync('/usr/bin/pgrep', ['-P', String(pid)], { encoding: 'utf8' }).trim().split('\n').map(Number);
  } catch { return []; }
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function processTree() {
  return poll(() => {
    const helper = children(browser.pid).find((pid) => {
      try { return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }).includes('local-command-helper'); }
      catch { return false; }
    });
    if (!helper) return false;
    const worker = children(helper)[0];
    const leaf = worker && children(worker)[0];
    return leaf ? [helper, worker, leaf] : false;
  }, 'helper, worker and sleep');
}
async function allGone(pids) {
  await poll(() => pids.every((pid) => !alive(pid)), 'process tree cleanup');
}
async function clickButton(label) {
  return evaluate(`[...document.querySelectorAll('button')].find((e) => e.textContent.trim() === ${JSON.stringify(label)} && e.getClientRects().length && !e.disabled)?.click() ?? true`);
}

try {
  await start();
  const capability = await result('commandCapability', scope);
  assert.deepEqual(capability, { available: true, cwd: inside });
  log('installed-platform', { width: await evaluate('innerWidth'), workspaceSnapshot: true, scope });
  const unbound = await result('commandCapability', unboundScope);
  assert.equal(unbound.code, 'NO_WORKSPACE');

  // Submit the first write using the actual React form.
  await evaluate(`[...document.querySelectorAll('.local-turn details summary')]
    .find((e) => e.textContent === '本地命令').click(); true`);
  const firstForm = 'document.querySelector(\'form[aria-label="本地命令"]\')';
  await poll(() => evaluate(`${firstForm}.querySelector('button').disabled === false`), 'command form enabled');
  const testDependencies = process.env.PA_QA_BACKEND
    ? createRequire(pathToFileURL(resolve(process.env.PA_QA_BACKEND, 'package.json'))) : require;
  const { chromium } = testDependencies('playwright');
  const automation = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  const page = automation.contexts()[0].pages().find(page => page.url() === 'app://personal-agent/desktop/local');
  const form = page.getByRole('form', { name: '本地命令' }).first();
  await form.getByRole('combobox').first().selectOption('uppercase');
  await form.getByLabel('输入路径').fill(source);
  await form.getByLabel('保存输出').selectOption('create');
  await form.getByLabel('保存路径').fill('generated.txt');
  await form.getByRole('button', { name: '运行命令', exact: true }).click();
  await automation.close();
  const direct = await poll(async () => {
    const result = (await records()).find(({ command }) => command?.spec.save?.path === 'generated.txt');
    return result?.state === 'succeeded' && result;
  }, 'React form new file');
  const generated = join(inside, 'generated.txt');
  assert.equal(readFileSync(generated, 'utf8'), 'WORKBENCH\n');
  assert.equal(direct.command.process.stdout, 'WORKBENCH\n');
  assert.equal(direct.command.process.cwd, inside);
  assert.equal(direct.command.process.executable, '/usr/bin/tr');
  assert.equal(direct.command.process.exitCode, 0);
  const inode = statSync(generated).ino;
  const overwrite = await run(scope, { tool: 'read', input: source, save: { kind: 'overwrite', path: 'generated.txt' } });
  await state(overwrite, 'succeeded');
  assert.notEqual(statSync(generated).ino, inode);
  assert.equal(readFileSync(generated, 'utf8'), 'workbench\n');
  log('inside-create-and-atomic-overwrite', { command: direct.command.process.executable, stdout: direct.command.process.stdout,
    exitCode: direct.command.process.exitCode, inodeChanged: true });

  for (const kind of ['create', 'overwrite']) {
    for (const decision of ['deny', 'allow']) {
      const path = join(outside, kind + '-' + decision);
      if (kind === 'overwrite') writeFileSync(path, 'old');
      const id = await run(scope, { tool: 'uppercase', input: source, save: { kind, path } });
      const approval = await pending(id, 'save');
      const before = kind === 'overwrite' ? 'old' : null;
      const read = () => existsSync(path) ? readFileSync(path, 'utf8') : null;
      assert.equal(read(), before);
      if (kind === 'create' && decision === 'allow') {
        await clickButton('查看审批');
        await poll(() => evaluate('document.querySelector("dialog[open]")?.textContent.includes("批准本次文件操作")'), 'visible approval dialog');
        assert.equal(await evaluate('document.activeElement.textContent.trim()'), '拒绝');
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
        await poll(() => evaluate('document.activeElement.textContent.trim() === "仅允许本次"'), 'Tab to Allow');
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await poll(() => evaluate('document.activeElement.textContent.trim() === "查看审批"'), 'focus restored');
        await clickButton('查看审批');
        await clickButton('仅允许本次');
      } else await decide(approval, decision);
      await state(id, decision === 'allow' ? 'succeeded' : 'denied');
      assert.equal(read(), decision === 'allow' ? 'WORKBENCH\n' : before);
      assert.equal(readFileSync(source, 'utf8'), 'workbench\n');
      const latest = await find(approval.id);
      assert.equal(latest.events.find(({ approval }) => approval === decision)?.approval, decision);
      log('outside-' + kind + '-' + decision, { before, after: read(), attemptId: id });
    }
  }
  for (const [label, base] of [['inside', inside], ['outside', outside]]) {
    for (const decision of ['deny', 'allow']) {
      const path = join(base, 'delete-' + decision);
      writeFileSync(path, 'delete fixture');
      const id = await run(scope, { tool: 'read', input: source, deletePath: path });
      const approval = await pending(id, 'delete');
      assert.equal(readFileSync(path, 'utf8'), 'delete fixture');
      await decide(approval, decision);
      await state(id, decision === 'allow' ? 'succeeded' : 'denied');
      assert.equal(existsSync(path), decision === 'deny');
      log(label + '-delete-' + decision, { beforeExists: true, afterExists: existsSync(path), attemptId: id });
    }
  }

  const linked = join(inside, 'linked');
  const target = join(outside, 'link-target');
  writeFileSync(target, 'linked old');
  symlinkSync(target, linked);
  const linkedRead = await state(await run(scope, { tool: 'read', input: 'linked' }), 'succeeded');
  assert.equal(linkedRead.command.process.stdout, 'linked old');
  const linkRun = await run(scope, { tool: 'read', input: source, save: { kind: 'overwrite', path: 'linked' } });
  const linkApproval = await pending(linkRun, 'save');
  assert.equal(linkApproval.targets[0].path, target);
  assert.equal(readFileSync(linked, 'utf8'), 'linked old');
  await decide(linkApproval, 'allow');
  await state(linkRun, 'succeeded');
  assert.equal(readFileSync(linked, 'utf8'), 'workbench\n');
  const linkDelete = await run(scope, { tool: 'read', input: source, deletePath: 'linked' });
  await decide(await pending(linkDelete, 'delete'), 'allow');
  await state(linkDelete, 'succeeded');
  assert.equal(existsSync(linked), false);
  assert.equal(readFileSync(target, 'utf8'), 'workbench\n');
  log('symlink-overwrite-and-delete', { realTargetShown: true, linkRemoved: true, referentPreserved: true });

  for (const decision of ['allow', 'deny']) {
    const saved = join(inside, 'partial-save-' + decision);
    const later = join(outside, 'partial-delete-' + decision);
    writeFileSync(later, 'pending');
    const id = await run(scope, { tool: 'uppercase', input: source, save: { kind: 'create', path: saved }, deletePath: later });
    const approval = await pending(id, 'delete');
    const inode = statSync(saved).ino;
    assert.equal(readFileSync(saved, 'utf8'), 'WORKBENCH\n');
    assert.equal(readFileSync(later, 'utf8'), 'pending');
    await decide(approval, decision);
    await state(id, decision === 'allow' ? 'succeeded' : 'denied');
    assert.equal(statSync(saved).ino, inode);
    assert.equal(readFileSync(saved, 'utf8'), 'WORKBENCH\n');
    assert.equal(existsSync(later), decision === 'deny');
    log('partial-save-then-' + decision, { sameInode: true, laterTargetExists: existsSync(later), attemptId: id });
  }

  const sideEffect = join(inside, 'before-approval');
  const unapproved = join(inside, 'stop-delete');
  writeFileSync(unapproved, 'keep');
  const cancelApproval = await run(approvalScope, {
    tool: 'uppercase', input: source, save: { kind: 'create', path: sideEffect }, deletePath: unapproved,
  });
  const stale = await pending(cancelApproval, 'delete');
  assert.equal(readFileSync(sideEffect, 'utf8'), 'WORKBENCH\n');
  await Promise.all([result('cancelTurn', approvalScope), result('cancelTurn', approvalScope)]);
  assert.equal((await decide(stale, 'allow')).execution.state, 'expired');
  await state(cancelApproval, 'cancelled');
  assert.equal(readFileSync(unapproved, 'utf8'), 'keep');
  log('stop-awaiting-approval', { existingWrite: true, lateAllow: 'expired', pendingTargetUnchanged: true });

  const stopping = await run(stopScope, { tool: 'wait', input: '60' });
  await state(stopping, 'running');
  const stoppedPids = await processTree();
  await poll(() => evaluate(`(() => {
    const turn = [...document.querySelectorAll('.local-turn')].find((item) => item.textContent.includes('验收轮次 3'));
    const button = [...(turn?.querySelectorAll('button') ?? [])].find((item) => item.textContent === '取消本轮执行');
    if (!button) return false;
    button.click();
    return true;
  })()`), 'visible Stop button');
  await poll(() => evaluate('document.querySelector("dialog[open]")?.textContent.includes("待审批操作将失效")'), 'visible Stop dialog');
  await clickButton('取消本轮');
  const stopped = await state(stopping, 'cancelled');
  await allGone(stoppedPids);
  assert.equal(stopped.command.process.end, 'cancelled');
  assert.equal(stopped.command.process.signal, 9);
  assert.ok(stopped.events.some(({ state }) => state === 'stopping'));
  log('stop-process-tree', { pids: stoppedPids, allGone: true, signal: 9, attemptId: stopping });

  const nonzero = (await state(await run(scope, { tool: 'match', input: source, query: 'no matches' }), 'failed')).command.process;
  assert.equal(nonzero.end, 'nonzero');
  assert.equal(nonzero.exitCode, 1);
  const failure = (await state(await run(scope, { tool: 'read', input: 'missing' }), 'failed')).command.process;
  assert.equal(failure.end, 'launch-failed');
  assert.ok(failure.stderr.includes('普通输入文件'));
  assert.equal(failure.startedAt, undefined);
  const block = (await state(await run(scope, { tool: 'probe', input: source }), 'failed')).command.process;
  assert.equal(block.end, 'sandbox-blocked');
  assert.equal(readFileSync(source, 'utf8'), 'workbench\n');
  log('process-outcomes', { nonzero: nonzero.exitCode, failure: failure.stderr.trim(), blocked: block.end });

  const timed = await run(scope, { tool: 'wait', input: '60' });
  await state(timed, 'running');
  const timeoutPids = await processTree();
  const timeout = await state(timed, 'failed', 40);
  await allGone(timeoutPids);
  assert.equal(timeout.command.process.end, 'timeout');
  assert.ok(timeout.command.process.durationMs >= 29_500);
  log('timeout', { durationMs: timeout.command.process.durationMs, signal: timeout.command.process.signal, allGone: true });

  const resumeSave = join(inside, 'resume-file');
  const resumeDelete = join(outside, 'resume-delete');
  writeFileSync(resumeDelete, 'delete after restart');
  const interrupted = await run(crashScope, {
    tool: 'uppercase', input: source, save: { kind: 'create', path: resumeSave }, deletePath: resumeDelete,
  });
  const revoke = await pending(interrupted, 'delete');
  const resumeInode = statSync(resumeSave).ino;
  const crashRun = await run(scope, { tool: 'wait', input: '60' });
  await state(crashRun, 'running');
  const crashedPids = await processTree();
  await quit('SIGKILL');
  await allGone(crashedPids);
  await start();
  assert.equal((await state(crashRun, 'interrupted')).command.process.end, 'interrupted');
  await state(interrupted, 'interrupted');
  assert.equal((await decide(revoke, 'allow')).execution.state, 'expired');
  assert.equal(readFileSync(resumeDelete, 'utf8'), 'delete after restart');
  const retryId = await retry(crashScope, interrupted);
  const newApproval = await pending(retryId, 'delete');
  assert.notEqual(newApproval.id, revoke.id);
  assert.equal(statSync(resumeSave).ino, resumeInode);
  await decide(newApproval, 'allow');
  const resumed = await state(retryId, 'succeeded');
  assert.equal(resumed.command.processFromAttemptId, interrupted);
  assert.equal(readFileSync(resumeSave, 'utf8'), 'WORKBENCH\n');
  assert.equal(statSync(resumeSave).ino, resumeInode);
  assert.equal(existsSync(resumeDelete), false);
  log('crash-recovery', { allGone: true, oldAttempt: interrupted, newAttempt: retryId, oldApproval: revoke.id,
    newApproval: newApproval.id, sameInode: true, processFromAttemptId: resumed.command.processFromAttemptId });

  const gracefulRun = await run(scope, { tool: 'wait', input: '60' });
  await state(gracefulRun, 'running');
  const gracefulPids = await processTree();
  await quit('SIGTERM');
  await allGone(gracefulPids);
  await start();
  const graceful = await state(gracefulRun, 'interrupted');
  assert.equal(graceful.command.process.end, 'cancelled');
  log('graceful-quit', { allGone: true, end: graceful.command.process.end });

  renameSync(inside, join(dir, 'relocated'));
  const invalid = await result('commandCapability', invalidScope);
  assert.equal(invalid.code, 'WORKSPACE_INVALID');
  assert.equal((await ipc('runCommand', { ...invalidScope, id: randomUUID(), spec: { tool: 'wait', input: '1' } })).code, 'WORKSPACE_INVALID');
  log('invalid-workspace', { code: invalid.code, unbound: unbound.code, commandRejected: true });
} finally {
  if (browser) await quit();
  log('profile', { dir });
}
