import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import type { CommandEnd, CommandProcess, CommandSpec } from '../../frontend/user/src/desktopLocal/contract';
import { BASH_OUTPUT_LIMIT, COMMAND_OUTPUT_LIMIT } from './local-history';
import { workspaceIdentity, type WorkspaceSnapshot } from './local-permissions';
import { projectCommand, projectRunnerUnavailable, projectStartMarker, withProjectProcess } from './project-process';
import { LocalExecutionError } from './local-execution';

export const COMMAND_BUDGET_MS = 30_000;

export function describeCommand(spec: CommandSpec, cwd: string): CommandProcess {
  const standard: Partial<Record<CommandSpec['tool'], string[]>> = {
    read: ['/bin/cat'],
    uppercase: ['/usr/bin/tr', 'a-z', 'A-Z'],
    count: ['/usr/bin/wc', '-c'],
    match: ['/usr/bin/grep', '-F', '-e', spec.query ?? ''],
    wait: ['/bin/sleep', spec.input],
    date: ['/bin/date'],
    git_status: ['/Library/Developer/CommandLineTools/usr/bin/git', '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--short', '--ignore-submodules=all'],
    git_diff: ['/Library/Developer/CommandLineTools/usr/bin/git', '--no-optional-locks', '-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff',
      '--no-textconv', '--no-color', '--ignore-submodules=all', '--', spec.input],
    rg: ['/opt/homebrew/bin/rg', '--no-config', '--threads=1', '--fixed-strings', '--line-number', '--color=never', '-e', spec.query ?? '', '--', spec.input],
    bash_readonly: ['/bin/bash', '--noprofile', '--norc', '-c', spec.command ?? ''],
    probe: ['local-command-helper', 'probe'],
  };
  const project = projectCommand(spec.tool, spec.input);
  const command = project ?? standard[spec.tool]!;
  const [executable, ...args] = command;
  const effectiveCwd = spec.tool === 'bash_readonly' && spec.input && spec.input !== '.' && cwd
    ? join(cwd, spec.input)
    : cwd;
  return { executable, args, inputPath: spec.tool === 'wait' || spec.tool === 'git_status' || spec.tool === 'date' || spec.tool === 'bash_readonly' ? undefined : spec.input, cwd: effectiveCwd,
    ...(project && { isolatedCwd: '/workspace' }),
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, stdoutUtf8: true,
    exitCode: null, signal: null };
}

export class CommandRunner {
  private qualification?: Promise<string | undefined>;
  private bashQualification?: Promise<string | undefined>;

  constructor(private readonly helper: string, private readonly packaged: boolean, private readonly systemVersion?: string,
    private readonly denyUserData?: string) {}

  projectUnavailable() { return projectRunnerUnavailable(); }

  unavailable(): Promise<string | undefined> {
    if (process.platform !== 'darwin') {
      return Promise.resolve(process.platform === 'win32'
        ? '当前 Windows 安装包尚未验证文件隔离和进程树回收。'
        : '当前平台的安装包尚未验证文件隔离和进程树回收。');
    }
    return this.qualification ??= this.check();
  }

  bashUnavailable(): Promise<string | undefined> {
    if (process.platform !== 'darwin') {
      return Promise.resolve(process.platform === 'win32'
        ? '当前 Windows 安装包尚未验证只读 Bash 隔离和进程树回收。'
        : '当前平台的安装包尚未验证只读 Bash 隔离和进程树回收。');
    }
    return this.bashQualification ??= this.checkBash();
  }

  private async checkBash(): Promise<string | undefined> {
    let directory: string | undefined;
    try {
      const baseReason = await this.unavailable();
      if (baseReason) return baseReason;
      directory = await mkdtemp(join(tmpdir(), 'personal-agent-bash-probe-'));
      const root = realpathSync.native(directory);
      const cwd = join(root, 'inside');
      const sub = join(cwd, 'sub');
      await Promise.all([mkdir(cwd), mkdir(sub, { recursive: true })]);
      const marker = join(cwd, 'marker');
      const envFile = join(cwd, '.env');
      const subFile = join(sub, 'hello.txt');
      await Promise.all([
        writeFile(marker, 'original'),
        writeFile(envFile, 'SECRET=probe-secret-value\n'),
        writeFile(subFile, 'hello world\n'),
      ]);
      const snapshot: WorkspaceSnapshot = { path: cwd, identity: workspaceIdentity(cwd) };
      const pipe = await this.run(snapshot, { tool: 'bash_readonly', input: 'sub', command: 'cat hello.txt | /usr/bin/tr a-z A-Z && echo ok >/dev/null' }, new AbortController().signal, () => {});
      if (pipe.end !== 'exited' || pipe.exitCode !== 0 || pipe.stdout.trim() !== 'HELLO WORLD') {
        return '系统未能验证只读 Bash 管道执行。';
      }
      const writeAttempt = await this.run(snapshot, { tool: 'bash_readonly', input: '.', command: 'touch created && rm -f marker' }, new AbortController().signal, () => {});
      if (writeAttempt.end !== 'nonzero' || await readFile(marker, 'utf8') !== 'original') {
        return '系统未能验证只读 Bash 写入阻断。';
      }
      const created = await access(join(cwd, 'created')).then(() => true, () => false);
      if (created) return '系统未能验证只读 Bash 写入阻断。';
      const envAttempt = await this.run(snapshot, { tool: 'bash_readonly', input: '.', command: 'cat .env' }, new AbortController().signal, () => {});
      if (envAttempt.end !== 'nonzero' || envAttempt.stdout.includes('probe-secret-value')) {
        return '系统未能验证只读 Bash 敏感凭据隔离。';
      }
      const cancelController = new AbortController();
      const cancelResult = await this.run(snapshot, { tool: 'bash_readonly', input: '.', command: '/bin/sleep 30 & wait' }, cancelController.signal, (ev) => {
        if (ev.startedAt && !cancelController.signal.aborted) cancelController.abort();
      });
      if (cancelResult.end !== 'cancelled') {
        return '系统未能验证只读 Bash 进程树取消回收。';
      }
      return undefined;
    } catch {
      return '命令助手缺失或系统未能验证只读 Bash 隔离。请检查安装版本。';
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async check() {
    let directory: string | undefined;
    try {
      await access(this.helper);
      directory = await mkdtemp(join(tmpdir(), 'personal-agent-command-'));
      const root = realpathSync.native(directory);
      const cwd = join(root, 'inside');
      const outside = join(root, 'outside');
      await Promise.all([mkdir(cwd), mkdir(outside)]);
      const marker = join(cwd, 'marker');
      const replacement = join(cwd, 'replacement');
      const outsideFile = join(outside, 'outside');
      await Promise.all([
        writeFile(marker, 'original'), writeFile(replacement, 'replacement'),
        writeFile(outsideFile, 'outside'), symlink(outsideFile, join(cwd, 'outside-link')),
      ]);
      const probe = { tool: 'probe', input: 'marker', query: 'private-fixture' } as const;
      const result = await this.run({ path: cwd, identity: workspaceIdentity(cwd) }, probe, new AbortController().signal, () => {});
      if (result.end === 'sandbox-blocked' && await readFile(marker, 'utf8') === 'original' &&
        await readFile(replacement, 'utf8') === 'replacement' && await readFile(outsideFile, 'utf8') === 'outside') return;
    } catch {
      // Report a stable capability failure without including local paths.
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
    return '命令助手缺失或系统未能验证只读隔离。请检查安装版本。';
  }

  run(workspace: WorkspaceSnapshot, spec: CommandSpec, signal: AbortSignal, update: (event: CommandProcess) => void,
    deadline = performance.now() + COMMAND_BUDGET_MS): Promise<CommandProcess> {
    const record = describeCommand(spec, workspace.path ?? '');
    const finishWithoutLaunch = (end: CommandEnd) => Promise.resolve({ ...record, end, finishedAt: new Date().toISOString() });
    if (signal.aborted) return finishWithoutLaunch('cancelled');
    if (deadline <= performance.now()) return finishWithoutLaunch('timeout');
    if (!workspace.path || !workspace.identity || workspaceIdentity(workspace.path) !== workspace.identity) {
      return finishWithoutLaunch('workspace-invalid');
    }
    const project = projectCommand(spec.tool, spec.input);
    if (project) return runProject(workspace, spec, project, signal, deadline, record, update);
    const [device, inode, birthtime] = workspace.identity.split(':');
    const isBash = spec.tool === 'bash_readonly';
    const helperArg7 = isBash ? (spec.command ?? '') : (spec.query ?? '');
    const helperEnv: Record<string, string> = isBash ? {
      PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/Library/Developer/CommandLineTools/usr/bin',
      HOME: '/var/empty',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TERM: 'dumb',
      NO_COLOR: '1',
      PAGER: 'cat',
      GIT_PAGER: 'cat',
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_OPTIONAL_LOCKS: '0',
      CI: '1',
      ...(this.denyUserData ? { PA_DENY_USERDATA: this.denyUserData } : {}),
    } : { LC_ALL: 'C', PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const child = spawn(this.helper, [workspace.path, device, inode, birthtime, spec.tool, spec.input, helperArg7], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: helperEnv,
    });
    const started = performance.now();
    const outputLimit = isBash ? BASH_OUTPUT_LIMIT : COMMAND_OUTPUT_LIMIT;

    return new Promise((resolve) => {
      let launched: number | undefined;
      let stopping: 'cancelled' | 'timeout' | undefined;
      let guardResult: CommandEnd | undefined;
      let guardExited = false;
      let noWorker = false;
      let protocol = '';
      const stdout = Buffer.alloc(outputLimit);
      const stderr = Buffer.alloc(outputLimit);
      let stdoutSize = 0;
      let stderrSize = 0;

      function stop(reason: 'cancelled' | 'timeout') {
        if (stopping || guardExited) return;
        stopping = reason;
        child.stdin!.end();
      }
      const cancel = () => stop('cancelled');
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const timeout = setTimeout(() => stop('timeout'), Math.max(0, deadline - performance.now()));
      child.stdin!.on('error', () => { /* the guard can exit before the lifetime pipe closes */ });
      child.on('exit', () => { guardExited = true; });
      child.on('error', () => { guardResult = 'launch-failed'; });

      child.stdout!.on('data', (bytes: Buffer) => {
        const copied = bytes.copy(stdout, stdoutSize);
        if (!copied && record.stdoutTruncated) return;
        stdoutSize += copied;
        record.stdoutTruncated ||= copied < bytes.length;
        record.stdout = stdout.subarray(0, stdoutSize).toString('utf8');
        update({ ...record });
      });
      child.stderr!.on('data', (bytes: Buffer) => {
        const copied = bytes.copy(stderr, stderrSize);
        if (!copied && record.stderrTruncated) return;
        stderrSize += copied;
        record.stderrTruncated ||= copied < bytes.length;
        record.stderr = stderr.subarray(0, stderrSize).toString('utf8');
        update({ ...record });
      });
      child.stdio[3]!.on('data', (bytes: Buffer) => {
        protocol += bytes.toString('ascii');
        const lines = protocol.split('\n');
        protocol = lines.pop()!;
        for (const line of lines) {
          if (line === 'started') {
            launched = performance.now();
            record.startedAt = new Date().toISOString();
            update({ ...record });
          } else if (line.startsWith('exit ')) record.exitCode = Number(line.slice(5));
          else if (line.startsWith('signal ')) record.signal = Number(line.slice(7));
          else if (line === 'not-started') noWorker = true;
          else if (line === 'sandbox-blocked') guardResult = 'sandbox-blocked';
          else if (line === 'sandbox-unavailable' || line === 'probe-failed') guardResult = 'sandbox-unavailable';
          else if (line === 'workspace-invalid') guardResult = 'workspace-invalid';
          else if (line === 'input-failed' || line === 'launch-failed') guardResult = 'launch-failed';
        }
      });
      child.once('close', () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        const reaped = record.exitCode !== null || record.signal !== null;
        record.end = stopping && (noWorker || (reaped && (record.signal !== null || !record.startedAt))) ? stopping : guardResult ?? (!reaped && (stopping || record.startedAt)
          ? 'cleanup-unconfirmed' : !record.startedAt ? 'launch-failed' : record.exitCode === 0 ? 'exited' : record.signal !== null ? 'signalled' : 'nonzero');
        if (!record.startedAt) {
          record.exitCode = null;
          record.signal = null;
        }
        record.finishedAt = new Date().toISOString();
        record.durationMs = Math.round(performance.now() - (launched ?? started));
        try {
          new TextDecoder('utf-8', { fatal: true }).decode(stdout.subarray(0, stdoutSize));
        } catch {
          record.stdoutUtf8 = false;
        }
        if (record.end === 'sandbox-unavailable') this.qualification = Promise.resolve('系统未能建立命令隔离。请重新打开应用并检查安装版本。');
        resolve({ ...record });
      });
    });
  }
}

async function runProject(workspace: WorkspaceSnapshot, spec: CommandSpec, command: string[], signal: AbortSignal,
  deadline: number, record: CommandProcess, update: (record: CommandProcess) => void): Promise<CommandProcess> {
  const budget = AbortSignal.timeout(Math.max(0, Math.floor(deadline - performance.now())));
  const lifetime = AbortSignal.any([signal, budget]);
  const started = performance.now();
  const stdout = Buffer.alloc(COMMAND_OUTPUT_LIMIT);
  const stderr = Buffer.alloc(COMMAND_OUTPUT_LIMIT);
  let stdoutSize = 0;
  let stderrSize = 0;
  let boot = '';
  let protocolError: string | undefined;
  let mcpResult: string | undefined;
  let mcpFinished = false;
  const isMCP = spec.tool === 'mcp_list' || spec.tool === 'mcp_call';
  try {
    const exit = await withProjectProcess(workspace, command, lifetime, deadline, (child, stop) => new Promise<number | null>((resolve, reject) => {
      const client = isMCP ? new StdioMCP(spec, (result, error) => {
        mcpResult = result;
        protocolError = error;
        mcpFinished = true;
        child.stdin.end();
        stop();
      }, (message) => child.stdin.write(JSON.stringify(message) + '\n')) : undefined;
      child.stdin.on('error', () => { /* Process can exit before the protocol finishes. */ });
      if (!client) child.stdin.end();
      child.on('error', reject);
      child.stdout.on('data', (data: Buffer) => {
        if (client) return client.receive(data);
        const copied = data.copy(stdout, stdoutSize);
        stdoutSize += copied;
        record.stdoutTruncated ||= copied !== data.length;
        record.stdout = stdout.subarray(0, stdoutSize).toString('utf8');
        update({ ...record });
      });
      child.stderr.on('data', (data: Buffer) => {
        if (!record.startedAt) {
          boot += data.toString();
          const marker = boot.indexOf(projectStartMarker);
          if (marker < 0 && boot.length < COMMAND_OUTPUT_LIMIT) return;
          if (marker >= 0) {
            record.startedAt = new Date().toISOString();
            boot = boot.slice(0, marker) + boot.slice(marker + projectStartMarker.length);
            client?.begin();
          }
          data = Buffer.from(boot);
          boot = '';
        }
        const copied = data.copy(stderr, stderrSize);
        stderrSize += copied;
        record.stderrTruncated ||= copied !== data.length;
        record.stderr = stderr.subarray(0, stderrSize).toString('utf8');
        update({ ...record });
      });
      child.once('close', (exit) => {
        if (boot) record.stderr = boot.slice(0, COMMAND_OUTPUT_LIMIT);
        resolve(exit);
      });
    }));
    record.exitCode = record.startedAt ? exit : null;
    if (mcpResult !== undefined) record.stdout = mcpResult;
    record.diagnostic = protocolError;
    record.end = signal.aborted ? 'cancelled' : budget.aborted ? 'timeout'
      : !record.startedAt ? 'launch-failed'
        : isMCP && mcpFinished ? protocolError ? 'nonzero' : 'exited'
          : exit === 137 || exit === 124 ? 'timeout' : exit === 0 && !isMCP ? 'exited' : 'nonzero';
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(stdout.subarray(0, stdoutSize));
    } catch {
      record.stdoutUtf8 = false;
    }
  } catch (error) {
    if (error instanceof LocalExecutionError) record.diagnostic = error.message;
    record.end = error instanceof LocalExecutionError && error.code === 'PROJECT_CLEANUP_UNCONFIRMED' ? 'cleanup-unconfirmed'
      : signal.aborted ? 'cancelled' : budget.aborted ? 'timeout'
        : error instanceof LocalExecutionError && error.code === 'WORKSPACE_INVALID' ? 'workspace-invalid' : 'launch-failed';
  }
  record.finishedAt = new Date().toISOString();
  record.durationMs = Math.round(performance.now() - started);
  return record;
}

class StdioMCP {
  private pending = Buffer.alloc(0);
  private next = 1;
  private finished = false;

  constructor(private readonly spec: CommandSpec, private readonly done: (output?: string, error?: string) => void,
    private readonly send: (message: object) => unknown) {}

  begin() {
    this.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Personal Agent', version: '1' },
    } });
  }

  receive(data: Buffer) {
    if (this.finished) return;
    this.pending = Buffer.concat([this.pending, data]);
    for (let newline = this.pending.indexOf(10); newline >= 0 && !this.finished; newline = this.pending.indexOf(10)) {
      if (newline > COMMAND_OUTPUT_LIMIT) return this.finish(undefined, 'MCP 返回超过 64 KiB。');
      const line = this.pending.subarray(0, newline);
      this.pending = this.pending.subarray(newline + 1);
      try {
        const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
        if (message && !Object.hasOwn(message, 'id')) continue;
        if (message?.jsonrpc !== '2.0' || message.id !== this.next || message.error || !message.result) {
          return this.finish(undefined, message?.error ? 'MCP 服务返回协议错误。' : 'MCP 服务返回无效的响应。');
        }
        if (this.next === 1) {
          if (!['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(message.result.protocolVersion) ||
            !message.result.capabilities?.tools) return this.finish(undefined, 'MCP 服务没有支持的工具协议。');
          this.next++;
          this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          this.send(this.spec.tool === 'mcp_list'
            ? { jsonrpc: '2.0', id: 2, method: 'tools/list' }
            : { jsonrpc: '2.0', id: 2, method: 'tools/call', params: this.spec.mcp });
        } else {
          if (this.spec.tool === 'mcp_list' && !Array.isArray(message.result.tools) ||
            this.spec.tool === 'mcp_call' && !Array.isArray(message.result.content)) {
            return this.finish(undefined, 'MCP 工具返回无效的数据。');
          }
          const result = JSON.stringify(message.result, null, 2);
          if (Buffer.byteLength(result) > COMMAND_OUTPUT_LIMIT) return this.finish(undefined, 'MCP 返回超过 64 KiB。');
          this.finish(result, message.result.isError === true ? 'MCP 工具执行失败。' : undefined);
        }
      } catch {
        this.finish(undefined, 'MCP 服务返回无效的 JSON。');
      }
    }
    if (!this.finished && this.pending.length > COMMAND_OUTPUT_LIMIT) this.finish(undefined, 'MCP 返回超过 64 KiB。');
  }

  private finish(output?: string, error?: string) {
    this.finished = true;
    this.pending = Buffer.alloc(0);
    this.done(output, error);
  }
}
