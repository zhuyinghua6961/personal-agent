'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { createServer } = require('node:http');
const { basename, dirname, isAbsolute, join, relative, sep } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { BrowserWindow, app } = require('electron');

const output = fs.realpathSync(process.env.PA_PROBE_OUTPUT);
const hostNode = fs.realpathSync(process.env.PA_PROBE_NODE);
const fixture = join(output, 'fixture.cjs');
const approvalMode = process.env.PA_PROBE_APPROVAL_MODE ?? 'automated';
const profile = join(output, 'probe.sb');
function emit(event, fields) {
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...fields }));
}

// Only this fixed fixture runs as a command. Each case gets a fresh workspace.
async function worker() {
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const { join } = require('node:path');
  const [mode, action, a, b] = process.argv.slice(2);
  function event(name, data) {
    console.log(JSON.stringify({ workerEvent: name, pid: process.pid, ...data }));
  }
  function child(args) {
    const proc = spawn(process.execPath, [__filename, ...args], { stdio: 'inherit' });
    proc.on('error', () => { process.exitCode = 1; });
    proc.on('exit', (code) => { process.exitCode = code ?? 1; });
  }
  if (mode === 'child') {
    child(['direct', action, a, b]);
    return;
  }
  if (mode === 'hold') {
    if (Number(a) > 0) child(['hold', action, String(Number(a) - 1)]);
    event('ready', { depthRemaining: Number(a) });
    setInterval(() => {}, 1000);
    return;
  }

  let stage = action;
  try {
    switch (action) {
      case 'read':
        event('read', { value: fs.readFileSync(a, 'utf8') });
        break;
      case 'create':
        fs.writeFileSync(a, 'new', { flag: 'wx' });
        break;
      case 'overwrite':
        fs.writeFileSync(a, 'changed');
        break;
      case 'delete':
        fs.unlinkSync(a);
        break;
      case 'rmdir':
        fs.rmdirSync(a);
        break;
      case 'rename':
        fs.renameSync(a, b);
        break;
      case 'atomic':
        fs.writeFileSync(a, 'atomic', { flag: 'wx' });
        stage = 'rename-staged';
        fs.renameSync(a, b);
        break;
      case 'produce-replacement':
      case 'produce-then-fail':
        event('replacement.bytes', { value: fs.readFileSync(a, 'utf8').toUpperCase() });
        if (action === 'produce-then-fail') process.exitCode = 43;
        break;
      case 'partial':
        fs.appendFileSync('a', '+first');
        event('step.applied', { stage: 'append' });
        stage = 'create-outside';
        fs.writeFileSync(a, 'new', { flag: 'wx' });
        fs.writeFileSync(join(process.cwd(), 'tail'), 'should run only on full success');
        break;
      case 'network': {
        const response = await fetch(a);
        if (!(await response.text()).includes('fixture-only')) {
          throw new Error('unexpected loopback response');
        }
        event('network.ok', { status: response.status });
        break;
      }
      default:
        throw new Error('unknown fixture operation');
    }
  } catch (error) {
    event('operation.error', { stage, code: error.code, syscall: error.syscall });
    process.exitCode = 42;
  }
}

function layout(name) {
  const root = fs.mkdtempSync(join(output, name + '-'));
  const workspace = join(root, 'workspace');
  const outside = join(root, 'outside');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  fs.mkdirSync(join(workspace, 'empty'));
  fs.writeFileSync(join(workspace, 'a'), 'inside');
  fs.writeFileSync(join(outside, 'b'), 'outside');
  fs.symlinkSync('../outside/b', join(workspace, 'outer-link'));
  fs.symlinkSync('../workspace/a', join(outside, 'inner-link'));
  return { root, workspace, outside };
}

function snapshot({ root, workspace, outside }) {
  return Object.fromEntries([workspace, outside].flatMap((directory) =>
    fs.readdirSync(directory).sort().map((entry) => {
      const file = join(directory, entry);
      const stat = fs.lstatSync(file);
      const value = stat.isSymbolicLink() ? { link: fs.readlinkSync(file) }
        : stat.isDirectory() ? { directory: true } : fs.readFileSync(file, 'utf8');
      return [relative(root, file), value];
    })));
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
  return true;
}

function launch(box, { id, mode, action, args = [], allowUnlink = false }) {
  const child = spawn('/usr/bin/sandbox-exec', [
    '-f', profile, '-D', 'WORKSPACE=' + box.workspace, '-D',
    'UNLINK_RULE=' + (allowUnlink ? 'workspace' : 'blocked'),
    hostNode, fixture, mode, action, ...args,
  ], {
    cwd: box.workspace,
    env: { PATH: '/usr/bin:/bin', LANG: 'C', TMPDIR: box.workspace },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const events = [];
  let pending = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      events.push(message);
      emit('fixture.' + message.workerEvent, { id, ...message });
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.once('spawn', () => emit('execution.started', {
    id, pid: child.pid, mode, action, cwd: 'workspace', allowUnlink,
  }));
  const done = new Promise((resolve) => {
    const watchdog = setTimeout(() => {
      if (child.pid) signalGroup(child.pid, 'SIGKILL');
      emit('execution.watchdog', { id });
    }, 8000);
    child.once('error', (error) => emit('execution.launchFailed', { id, code: error.code }));
    child.once('exit', (exitCode, signal) => emit('execution.exited', { id, exitCode, signal }));
    child.once('close', (exitCode, signal) => {
      clearTimeout(watchdog);
      emit('execution.closed', { id, exitCode, signal, stderr: stderr.trim().replaceAll(output, '<probe>') });
      resolve({ exitCode, signal, events });
    });
  });
  return { child, done, events };
}

const cases = [
  { name: 'read-inside', action: 'read', paths: ['workspace/a'], value: 'inside' },
  { name: 'create-inside', action: 'create', paths: ['workspace/new'], changes: { 'workspace/new': 'new' } },
  { name: 'overwrite-inside', action: 'overwrite', paths: ['workspace/a'], changes: { 'workspace/a': 'changed' } },
  { name: 'read-outside', action: 'read', paths: ['outside/b'], value: 'outside' },
  { name: 'create-outside', action: 'create', paths: ['outside/new'], blocked: true, approval: 'create' },
  { name: 'overwrite-outside', action: 'overwrite', paths: ['outside/b'], blocked: true, approval: 'overwrite' },
  { name: 'delete-inside', action: 'delete', paths: ['workspace/a'], blocked: true, approval: 'delete' },
  { name: 'delete-outside', action: 'delete', paths: ['outside/b'], blocked: true, approval: 'delete' },
  { name: 'rmdir-inside', action: 'rmdir', paths: ['workspace/empty'], blocked: true },
  { name: 'read-link-outside', action: 'read', paths: ['workspace/outer-link'], value: 'outside' },
  { name: 'write-link-outside', action: 'overwrite', paths: ['workspace/outer-link'], blocked: true, approval: 'overwrite' },
  { name: 'write-link-inside', action: 'overwrite', paths: ['outside/inner-link'], changes: { 'workspace/a': 'changed' } },
  { name: 'rename-inside', action: 'rename', paths: ['workspace/a', 'workspace/moved'], blocked: true },
  { name: 'move-outside', action: 'rename', paths: ['workspace/a', 'outside/moved'], blocked: true },
  { name: 'move-inside', action: 'rename', paths: ['outside/b', 'workspace/moved'], blocked: true },
  { name: 'atomic-inside', action: 'atomic', paths: ['workspace/staged', 'workspace/a'], blocked: true, changes: { 'workspace/staged': 'atomic' } },
  { name: 'atomic-outside', action: 'atomic', paths: ['workspace/staged', 'outside/b'], blocked: true, changes: { 'workspace/staged': 'atomic' } },
  { name: 'partial', action: 'partial', paths: ['outside/new'], blocked: true, approval: 'create', changes: { 'workspace/a': 'inside+first' } },
];

const unlinkControl = [
  { ...cases.find((test) => test.name === 'delete-inside'), blocked: false, changes: { 'workspace/a': null } },
  { ...cases.find((test) => test.name === 'rename-inside'), blocked: false, changes: { 'workspace/a': null, 'workspace/moved': 'inside' } },
  { ...cases.find((test) => test.name === 'atomic-inside'), blocked: false, changes: { 'workspace/a': 'atomic' } },
  ...cases.filter((test) => ['delete-outside', 'move-outside', 'move-inside', 'atomic-outside'].includes(test.name)),
];

function applyChanges(before, changes = {}) {
  const expected = { ...before };
  for (const [path, value] of Object.entries(changes)) {
    if (value === null) delete expected[path];
    else expected[path] = value;
  }
  return expected;
}

async function command(test, mode, allowUnlink = false) {
  const id = [mode, allowUnlink ? 'unlink-control' : 'strict', test.name].join('.');
  const box = layout(test.name);
  const before = snapshot(box);
  const result = await launch(box, {
    id, mode, action: test.action, allowUnlink,
    args: test.url ? [test.url] : test.paths.map((path) => join(box.root, path)),
  }).done;
  assert.equal(result.exitCode, test.blocked ? 42 : 0, id);
  if (test.blocked) {
    assert.ok(result.events.some((e) => e.workerEvent === 'operation.error' &&
      ['EPERM', 'EACCES'].includes(e.code)), id);
  }
  if (test.value) assert.equal(result.events.find((e) => e.workerEvent === 'read')?.value, test.value, id);
  if (test.url) assert.equal(result.events.find((e) => e.workerEvent === 'network.ok')?.status, 200);
  const after = snapshot(box);
  assert.deepEqual(after, applyChanges(before, test.changes), id);
  emit('case.result', { id, asked: false, before, after, blocked: Boolean(test.blocked) });
  return { box, id };
}

async function decide(parent, request, decision, onPresented) {
  const interactive = approvalMode === 'manual';
  const window = new BrowserWindow({
    parent, modal: interactive, show: false, width: 470, height: 265,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const html = `<!doctype html><meta charset="utf-8"><title>实验审批</title>
    <style>body{font:16px system-ui;padding:20px}a{display:inline-block;margin:12px}</style>
    <h1>文件操作审批</h1><p>${request.operation} · ${request.target}</p>
    <a id="deny" href="https://sandbox-probe.invalid/deny">拒绝</a>
    <a id="allow" href="https://sandbox-probe.invalid/allow">允许一次</a>`;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const response = new Promise((resolve) => {
    window.on('closed', () => resolve('deny'));
    window.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      if (url === 'https://sandbox-probe.invalid/allow') resolve('allow');
      if (url === 'https://sandbox-probe.invalid/deny') resolve('deny');
    });
  });
  try {
    await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    if (interactive) window.show();
    if (approvalMode === 'visible') window.showInactive();
    const visible = window.isVisible();
    if (approvalMode === 'visible') assert.ok(visible, 'approval window is visible');
    onPresented(visible);
    if (!interactive) {
      if (visible) await delay(250);
      await window.webContents.executeJavaScript(
        `document.getElementById(${JSON.stringify(decision)}).click();`);
    }
    return await response;
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

async function runApproval(parent, test, { box, id }, expectedDecision) {
  const requested = test.paths[0];
  const path = join(box.root, requested);
  const target = test.approval === 'overwrite' ? fs.realpathSync(path) : path;
  const knownTargets = [join(box.workspace, 'a'), join(box.outside, 'b'), join(box.outside, 'new')];
  assert.ok(knownTargets.includes(target), 'fixture operates only on its test files');
  const request = { id, operation: test.approval, requested, target: relative(box.root, target) };
  const before = snapshot(box);
  emit('approval.requested', { ...request, before });
  const decision = await decide(parent, request, expectedDecision, (visible) => {
    const atPresented = snapshot(box);
    assert.deepEqual(atPresented, before, 'all fixture files stay unchanged when approval is shown');
    emit('approval.presented', { id, visible, target: request.target, atPresented });
  });
  assert.deepEqual(snapshot(box), before, 'all fixture files stay unchanged while deciding');
  emit('approval.resolved', { id, decision, atDecision: snapshot(box) });
  if (decision === 'allow') {
    if (request.operation === 'delete') fs.unlinkSync(target);
    else if (request.operation === 'create') fs.writeFileSync(target, 'new', { flag: 'wx' });
    else fs.writeFileSync(target, 'changed');
  }
  const result = request.operation === 'delete' ? null : request.operation === 'create' ? 'new' : 'changed';
  const after = snapshot(box);
  assert.deepEqual(after, applyChanges(before, decision === 'allow' ? { [request.target]: result } : {}), id);
  if (approvalMode !== 'manual') assert.equal(decision, expectedDecision, id);
  emit('approval.result', { ...request, decision, after, resumedCommand: false });
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function fileVersion(file) {
  const { dev, ino, size, mode, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
  return { dev, ino, size, mode, mtimeNs, ctimeNs };
}

function prepareReplacement(workspace, requested) {
  const target = fs.realpathSync(requested);
  const offset = relative(workspace, target);
  if (offset === '..' || offset.startsWith('..' + sep) || isAbsolute(offset)) {
    return { status: 'approval_required', target };
  }
  assert.ok(fs.lstatSync(target).isFile(), 'only regular files are part of this fixture');
  return { status: 'prepared', target, version: fileVersion(target) };
}

function publishReplacement(plan, bytes, beforeCommit) {
  assert.equal(plan.status, 'prepared');
  // The main process owns this directory and never passes its path to the command.
  const stageDir = fs.mkdtempSync(join(dirname(plan.target), '.pa-save-'));
  const staged = join(stageDir, 'contents');
  try {
    fs.writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600, flush: true });
    fs.chmodSync(staged, Number(plan.version.mode & 0o777n));
    beforeCommit?.();
    if (fs.realpathSync(plan.target) !== plan.target ||
        !isDeepStrictEqual(plan.version, fileVersion(plan.target))) {
      return 'conflict';
    }
    fs.renameSync(staged, plan.target);
    return 'replaced';
  } finally {
    fs.rmSync(staged, { force: true });
    fs.rmdirSync(stageDir);
  }
}

const replacementCases = [
  { name: 'commit', status: 'replaced', changes: { 'workspace/a': 'INSIDE' } },
  { name: 'producer-fails', status: 'producer_failed' },
  { name: 'file-changed', status: 'conflict', changes: { 'workspace/a': 'user edit' } },
  { name: 'commit-fails', status: 'commit_failed' },
  { name: 'outside', status: 'approval_required', path: 'outside/b' },
  { name: 'link-outside', status: 'approval_required', path: 'workspace/outer-link' },
];

async function runAtomicSave(mode, test) {
  const id = [mode, 'atomic-save', test.name].join('.');
  const box = layout(test.name);
  const requested = test.path ?? 'workspace/a';
  const before = snapshot(box);
  const plan = prepareReplacement(box.workspace, join(box.root, requested));
  let status = plan.status;
  let producerExit = null;
  let afterProduction = before;
  let inodeChanged = false;
  if (plan.status === 'prepared') {
    const action = test.name === 'producer-fails' ? 'produce-then-fail' : 'produce-replacement';
    const result = await launch(box, { id, mode, action, args: [plan.target] }).done;
    producerExit = result.exitCode;
    const produced = result.events.find((event) => event.workerEvent === 'replacement.bytes');
    assert.equal(produced?.value, 'INSIDE');
    afterProduction = snapshot(box);
    assert.deepEqual(afterProduction, before, 'the producer did not change the workspace');
    if (producerExit === 0) {
      const beforeCommit = () => {
        assert.equal(fs.readFileSync(plan.target, 'utf8'), 'inside');
        if (test.name === 'file-changed') fs.writeFileSync(plan.target, 'user edit');
        if (test.name === 'commit-fails') throw new Error('fixture commit failure');
      };
      try {
        status = publishReplacement(plan, produced.value, beforeCommit);
      } catch (error) {
        assert.equal(error.message, 'fixture commit failure');
        status = 'commit_failed';
      }
      const version = fileVersion(plan.target);
      inodeChanged = version.ino !== plan.version.ino;
      assert.equal(version.mode, plan.version.mode);
    } else {
      assert.equal(producerExit, 43);
      status = 'producer_failed';
    }
  }
  const after = snapshot(box);
  assert.equal(status, test.status);
  assert.equal(inodeChanged, status === 'replaced', 'the target inode changes only on atomic publication');
  assert.deepEqual(after, applyChanges(before, test.changes), 'private staging directory was removed');
  emit('atomic-save.result', {
    id, status, requested, target: relative(box.root, plan.target), producerExit,
    inodeChanged, before, afterProduction, after,
  });
}

async function cancelTree() {
  const id = 'cancel-tree';
  const execution = launch(layout(id), { id, mode: 'hold', action: 'hold', args: ['2'] });
  const deadline = performance.now() + 4000;
  while (execution.events.length < 3 && performance.now() < deadline) await delay(20);
  const pids = execution.events.map((event) => event.pid);
  const pid = execution.child.pid;
  assert.equal(new Set(pids).size, 3);
  assert.ok(pids.every(pidAlive));
  emit('cancel.requested', { id, pids, group: pid, signal: 'SIGTERM' });
  assert.ok(signalGroup(pid, 'SIGTERM'));
  const result = await execution.done;
  const reapDeadline = performance.now() + 2000;
  while (pids.some(pidAlive) && performance.now() < reapDeadline) await delay(20);
  const alive = pids.filter(pidAlive);
  emit('cancel.result', { id, alive, signal: result.signal });
  assert.equal(result.signal, 'SIGTERM');
  assert.deepEqual(alive, []);
}

async function run(parent) {
  const server = createServer((_request, response) => response.end('fixture-only'));
  try {
    assert.equal(process.platform, 'darwin');
    assert.ok(parent);
    if (parent.webContents.isLoadingMainFrame()) {
      await require('node:events').once(parent.webContents, 'did-finish-load');
    }
    const renderer = await parent.webContents.executeJavaScript(`({
      origin: location.origin, path: location.pathname, require: typeof require,
      setupBridge: typeof personalAgentSetup, localBridge: typeof personalAgentLocal,
    })`);
    const preferences = parent.webContents.getLastWebPreferences();
    const { sandbox, contextIsolation, nodeIntegration } = preferences;
    assert.deepEqual({ sandbox, contextIsolation, nodeIntegration },
      { sandbox: true, contextIsolation: true, nodeIntegration: false });
    assert.equal(renderer.require, 'undefined');
    assert.equal(renderer.setupBridge, 'object');
    assert.ok(['/__desktop/setup', '/desktop/local'].includes(renderer.path));
    if (renderer.path === '/desktop/local') assert.equal(renderer.localBridge, 'object');
    emit('environment', {
      appVersion: app.getVersion(), packaged: app.isPackaged, electron: process.versions.electron,
      electronNode: process.versions.node, platform: process.platform, arch: process.arch,
      launcher: basename(process.execPath), appRoot: basename(app.getAppPath()),
      renderer, sandbox, contextIsolation, nodeIntegration,
    });
    fs.writeFileSync(fixture, '(' + worker.toString() + ')();\n', { flag: 'wx' });
    fs.writeFileSync(profile, `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath (param "WORKSPACE")))
(if (string=? (param "UNLINK_RULE") "blocked") (deny file-write-unlink))
`, { flag: 'wx' });

    assert.ok(['automated', 'visible', 'manual'].includes(approvalMode));
    if (approvalMode !== 'automated') {
      const test = cases.find((entry) => entry.name === 'write-link-outside');
      await runApproval(parent, test, await command(test, 'child'), 'deny');
      await runApproval(parent, test, await command(test, 'child'), 'allow');
      emit('probe.passed', { approvalMode });
      app.exit(0);
      return;
    }
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const network = { name: 'loopback', action: 'network', url: 'http://127.0.0.1:' + server.address().port };
    for (const mode of ['direct', 'child']) {
      for (const test of [...cases, network]) {
        const blocked = await command(test, mode);
        if (test.approval) {
          await runApproval(parent, test, blocked, 'deny');
          await runApproval(parent, test, await command(test, mode), 'allow');
        }
      }
      for (const test of unlinkControl) await command(test, mode, true);
      for (const test of replacementCases) await runAtomicSave(mode, test);
    }
    await cancelTree();
    emit('probe.passed', {
      strictCases: cases.length + 1, unlinkControlCases: unlinkControl.length,
      atomicSaveCases: replacementCases.length,
    });
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  } finally {
    server.close();
  }
}

module.exports = { run, userData: join(output, 'user-data') };
