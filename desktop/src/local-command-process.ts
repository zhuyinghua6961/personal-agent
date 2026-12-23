import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import type { CommandEnd, CommandProcess, CommandSpec } from '../../frontend/user/src/desktopLocal/contract';
import { COMMAND_OUTPUT_LIMIT } from './local-history';
import { workspaceIdentity, type WorkspaceSnapshot } from './local-permissions';

export const COMMAND_BUDGET_MS = 30_000;

export function describeCommand(spec: CommandSpec, cwd: string): CommandProcess {
  const command = {
    read: ['/bin/cat'],
    uppercase: ['/usr/bin/tr', 'a-z', 'A-Z'],
    count: ['/usr/bin/wc', '-c'],
    match: ['/usr/bin/grep', '-F', '-e', spec.query ?? ''],
    wait: ['/bin/sleep', spec.input],
    git_status: ['/Library/Developer/CommandLineTools/usr/bin/git', '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--short', '--ignore-submodules=all'],
    git_diff: ['/Library/Developer/CommandLineTools/usr/bin/git', '--no-optional-locks', '-c', 'core.fsmonitor=false', 'diff', '--no-ext-diff',
      '--no-textconv', '--no-color', '--ignore-submodules=all', '--', spec.input],
    rg: ['/opt/homebrew/bin/rg', '--no-config', '--threads=1', '--fixed-strings', '--line-number', '--color=never', '-e', spec.query ?? '', '--', spec.input],
    probe: ['local-command-helper', 'probe'],
  }[spec.tool];
  const [executable, ...args] = command;
  return { executable, args, inputPath: spec.tool === 'wait' || spec.tool === 'git_status' ? undefined : spec.input, cwd,
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, stdoutUtf8: true,
    exitCode: null, signal: null };
}

export class CommandRunner {
  private qualification?: Promise<string | undefined>;

  constructor(private readonly helper: string, private readonly packaged: boolean, private readonly systemVersion?: string) {}

  unavailable(): Promise<string | undefined> {
    if (process.platform !== 'darwin') {
      return Promise.resolve(process.platform === 'win32'
        ? '当前 Windows 安装包尚未验证文件隔离和进程树回收。'
        : '当前平台的安装包尚未验证文件隔离和进程树回收。');
    }
    if (process.arch !== 'arm64' || release() !== '25.5.0' || this.systemVersion !== '26.5.1') {
      return Promise.resolve('当前 macOS 版本或架构尚未通过安装包命令隔离验收。');
    }
    if (!this.packaged) return Promise.resolve('请使用通过验收的 macOS 安装包运行受控命令。');
    return this.qualification ??= this.check();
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
    const [device, inode, birthtime] = workspace.identity.split(':');
    const child = spawn(this.helper, [workspace.path, device, inode, birthtime, spec.tool, spec.input, spec.query ?? ''], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { LC_ALL: 'C', PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    const started = performance.now();

    return new Promise((resolve) => {
      let launched: number | undefined;
      let stopping: 'cancelled' | 'timeout' | undefined;
      let guardResult: CommandEnd | undefined;
      let guardExited = false;
      let noWorker = false;
      let protocol = '';
      const stdout = Buffer.alloc(COMMAND_OUTPUT_LIMIT);
      const stderr = Buffer.alloc(COMMAND_OUTPUT_LIMIT);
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
