import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const installed = process.argv[2];
const backend = process.env.PA_QA_BACKEND;
if (!installed || !backend) throw new Error('Pass the installed .app path and set PA_QA_BACKEND for Playwright.');
const { chromium } = createRequire(resolve(backend, 'package.json'))('playwright');
const { LocalStore } = createRequire(import.meta.url)(fileURLToPath(new URL('../../dist/local-store.js', import.meta.url)));
const directory = mkdtempSync('/private/tmp/pa-project-tools.');
const workspace = join(directory, 'workspace');
const profile = join(directory, 'profile');
mkdirSync(workspace);
mkdirSync(profile);
writeFileSync(join(profile, 'config.json'), JSON.stringify({ localMode: true, windowBounds: { width: 820, height: 740 } }));
writeFileSync(join(directory, 'outside.txt'), 'outside stays');
symlinkSync('../outside.txt', join(workspace, 'outside-link'));
writeFileSync(join(workspace, '.env'), 'INERT_QA=fixture');
writeFileSync(join(workspace, 'keep.txt'), 'workspace original');
writeFileSync(join(workspace, 'package.json'), JSON.stringify({
  scripts: { test: 'node --test check.cjs', build: 'node build.cjs', verify: 'node verify.cjs' },
}));
writeFileSync(join(workspace, 'check.cjs'), `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
test('isolated project', async () => {
  assert.equal(process.cwd(), '/workspace');
  assert.equal(process.getuid(), 1000);
  assert.ok(!fs.existsSync('.env'));
  assert.ok(!fs.existsSync('outside-link'));
  assert.ok(!fs.existsSync('/var/run/docker.sock'));
  assert.equal(execFileSync('node', ['-p', '7 * 6']).toString().trim(), '42');
  assert.throws(() => fs.writeFileSync('/source/keep.txt', 'bad'));
  fs.writeFileSync('keep.txt', 'changed copy');
  fs.mkdirSync('moved');
  fs.renameSync('keep.txt', 'moved/renamed.txt');
  assert.equal(fs.readFileSync('moved/renamed.txt', 'utf8'), 'changed copy');
  fs.unlinkSync('moved/renamed.txt');
  assert.throws(() => fs.renameSync('/source/keep.txt', '/source/renamed.txt'));
  await new Promise((done, reject) => {
    const socket = net.connect({host:'192.0.2.1',port:80});
    socket.once('error', (error) => { assert.equal(error.code, 'ENETUNREACH'); done(); });
    socket.once('connect', () => reject(new Error('unexpected network')));
  });
});
`);
writeFileSync(join(workspace, 'build.cjs'), "require('node:fs').writeFileSync('build.txt','isolated build'); console.log('build complete');");
writeFileSync(join(workspace, 'verify.cjs'), "console.log('named npm script');");
writeFileSync(join(workspace, 'sleep.cjs'), `
const { spawn } = require('node:child_process');
spawn('node', ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' }).unref();
console.log('descendant running');
setInterval(()=>{},1000);
`);
writeFileSync(join(workspace, 'mcp.cjs'), `
const readline=require('node:readline');
const input=readline.createInterface({input:process.stdin});
input.on('line', line => {
  const request=JSON.parse(line);
  if (!request.id) return;
  let result;
  if (request.method==='initialize') result={protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'qa',version:'1'}};
  if (request.method==='tools/list') result={tools:[{name:'echo',inputSchema:{type:'object'}}]};
  if (request.method==='tools/call') result=request.params.name==='echo'
    ? {content:[{type:'text',text:'echo-'+request.params.arguments.value+' API_KEY=sk-fixtureOnlyFalseCredential012345'}]}
    : {content:[{type:'text',text:'unsupported fixture tool'}],isError:true};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,result})+'\\n');
});
setInterval(()=>{},1000);
`);

const projectId = randomUUID();
const sessionId = randomUUID();
const turnId = randomUUID();
const store = new LocalStore(join(profile, 'local/workspace.sqlite'));
store.update({ type: 'create-project', id: projectId, name: '隔离项目工具', instructions: '' });
store.setWorkspace(projectId, workspace);
store.update({ type: 'create-session', id: sessionId, projectId, title: '安装包验收' });
store.update({ type: 'append-turn', id: turnId, sessionId, content: '验收隔离项目命令与本机 MCP' });
store.close();
const port = await new Promise((done, reject) => {
  const listener = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const port = listener.address().port;
    listener.close(() => done(port));
  });
});
const origin = 'http://127.0.0.1:' + port;
const child = spawn(join(installed, 'Contents/MacOS/Personal Agent'), ['--user-data-dir=' + profile,
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, '--use-mock-keychain'], { stdio: 'ignore' });
async function until(check, message, duration = 22000) {
  const deadline = Date.now() + duration;
  do {
    const result = await check();
    if (result) return result;
    await delay(120);
  } while (Date.now() < deadline);
  throw new Error(message);
}

try {
  await until(() => fetch(origin + '/json/version').then(response => response.ok).catch(() => false), 'app did not start');
  const browser = await chromium.connectOverCDP(origin);
  const page = await until(() => browser.contexts()[0].pages().find(item => item.url().includes('/desktop/local')), 'local UI did not load');
  await page.getByText('本地命令', { exact: true }).click();
  const form = page.getByRole('form', { name: '本地命令' });
  const runButton = form.getByRole('button', { name: '运行命令', exact: true });
  const machine = () => page.evaluate(id => window.personalAgentLocal.executions(id).then(response => response.value), sessionId);
  async function command(tool, { input, name, args, outcome = 'succeeded' } = {}) {
    const before = new Set((await machine()).map(item => item.id));
    await form.getByRole('combobox').first().selectOption(tool);
    if (input) await form.getByLabel(tool === 'npm_script' ? 'npm 脚本名' : '工作区内脚本路径').fill(input);
    if (name) await form.getByLabel('MCP 工具名').fill(name);
    if (args) await form.getByLabel('MCP 参数').fill(JSON.stringify(args));
    await runButton.click();
    return until(async () => (await machine()).find(item => !before.has(item.id) && item.command?.spec.tool === tool &&
      (outcome === 'running' ? item.command.process.stdout.includes('descendant running') : item.state === outcome)), tool + ' did not reach ' + outcome);
  }
  const test = await command('npm_test');
  assert.match(test.command.process.stdout, /isolated project/);
  assert.equal(test.command.process.exitCode, 0);
  assert.equal(test.command.process.cwd, workspace);
  assert.equal(test.command.process.isolatedCwd, '/workspace');
  assert.match((await command('npm_build')).command.process.stdout, /build complete/);
  assert.match((await command('npm_script', { input: 'verify' })).command.process.stdout, /named npm script/);
  assert.equal(readFileSync(join(workspace, 'keep.txt'), 'utf8'), 'workspace original');
  assert.equal(readFileSync(join(directory, 'outside.txt'), 'utf8'), 'outside stays');
  assert.equal(existsSync(join(workspace, 'build.txt')), false);
  assert.equal(existsSync(join(workspace, 'moved')), false);
  assert.equal(existsSync(join(workspace, 'renamed.txt')), false);
  console.log(JSON.stringify({ name: 'project test, build, named script, isolation', cwd: test.command.process.isolatedCwd }));

  const list = await command('mcp_list', { input: 'mcp.cjs' });
  assert.match(list.command.process.stdout, /"name": "echo"/);
  const called = await command('mcp_call', { input: 'mcp.cjs', name: 'echo', args: { value: 'installed' } });
  assert.match(called.command.process.stdout, /echo-installed/);
  assert.match(called.command.process.stdout, /\[已脱敏\]/);
  assert.doesNotMatch(called.command.process.stdout, /sk-fixtureOnlyFalseCredential/);
  assert.doesNotMatch(readFileSync(join(profile, 'local/workspace.sqlite')).toString(), /sk-fixtureOnlyFalseCredential/);
  const failure = await command('mcp_call', { input: 'mcp.cjs', name: 'missing', args: {}, outcome: 'failed' });
  assert.match(failure.command.process.diagnostic, /MCP 工具执行失败/);
  console.log(JSON.stringify({ name: 'local MCP stdio discovery, success and error' }));

  const running = await command('node_script', { input: 'sleep.cjs', outcome: 'running' });
  const containers = () => execFileSync('docker', ['ps', '-aq', '--filter', 'name=personal-agent-project-'], { encoding: 'utf8' }).trim();
  assert.ok(containers());
  await page.getByRole('button', { name: '取消本轮执行', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '取消本轮', exact: true }).click();
  await until(async () => (await machine()).find(item => item.id === running.id)?.state === 'cancelled', 'cancellation did not settle');
  await until(() => !containers(), 'container and its descendants were not recovered');
  console.log(JSON.stringify({ name: 'cancellation reaped container with detached descendant', directory }));
  await browser.close();
} finally {
  child.kill();
}
