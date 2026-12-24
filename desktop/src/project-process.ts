import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { WorkspaceSnapshot } from './local-permissions';
import { workspaceIdentity } from './local-permissions';
import { LocalExecutionError } from './local-execution';

const docker = '/Applications/Docker.app/Contents/Resources/bin/docker';
const image = 'docker.io/library/node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202';
const cli = promisify(execFile);
const prefix = ['--config', '/var/empty', '--host', `unix://${join(homedir(), '.docker/run/docker.sock')}`];
const env = { PATH: '/usr/bin:/bin', HOME: homedir(), LC_ALL: 'C' };
const maxBytes = 256 * 1024 * 1024;
const privateFile = /^(?:\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.aws|\.ssh|\.docker|\.codex|\.gnupg|\.git-credentials|id_(?:rsa|ed25519)(?:\.pub)?|.*\.(?:pem|p12|key))$/i;
export const projectStartMarker = 'Personal Agent project process started\n';
const copyScript = "cp -R /source/. /workspace/ && printf '%s\\n' 'Personal Agent project process started' >&2 && exec \"$@\"";

function dockerCall(args: string[], signal?: AbortSignal) {
  return cli(docker, [...prefix, ...args], { env, signal, timeout: 8_000, maxBuffer: 128 * 1024 });
}

export async function projectRunnerUnavailable() {
  try {
    await access(docker, constants.X_OK);
    const { stdout } = await dockerCall(['info', '--format', '{{.OperatingSystem}}|{{.OSType}}|{{.Architecture}}']);
    if (stdout.trim() !== 'Docker Desktop|linux|aarch64') return '需要本机 Apple Silicon Docker Desktop。';
    await dockerCall(['image', 'inspect', image, '--platform', 'linux/arm64']);
    return undefined;
  } catch {
    return '项目命令需要启动本机 Docker Desktop，并准备 Node 24 隔离镜像。';
  }
}

async function snapshot(workspace: WorkspaceSnapshot, destination: string, signal: AbortSignal) {
  const root = workspace.path;
  if (!root || !workspace.identity || workspaceIdentity(root) !== workspace.identity) {
    throw new LocalExecutionError('WORKSPACE_INVALID', '本轮工作区已失效。');
  }
  let bytes = 0;
  let entries = 0;

  async function copy(source: string, target: string) {
    signal.throwIfAborted();
    if (++entries > 30_000) throw new LocalExecutionError('PROJECT_TOO_LARGE', '隔离副本最多包含 30,000 个目录项。');
    const listed = await lstat(source);
    if (await realpath(source).catch(() => null) !== source && !listed.isSymbolicLink()) {
      throw new LocalExecutionError('WORKSPACE_INVALID', '工作区在复制期间发生变化。');
    }
    if (listed.isDirectory()) {
      await mkdir(target, { mode: 0o755 });
      const children = await readdir(source);
      for (const name of children) {
        if (!privateFile.test(name)) await copy(join(source, name), join(target, name));
      }
      return;
    }
    if (listed.isSymbolicLink()) {
      const link = await readlink(source);
      const inside = relative(root!, resolve(source, '..', link));
      if (!isAbsolute(link) && inside !== '..' && !inside.startsWith('..' + sep) && !isAbsolute(inside)) await symlink(link, target);
      return;
    }
    if (!listed.isFile()) return;
    bytes += listed.size;
    if (bytes > maxBytes || listed.size > 32 * 1024 * 1024) {
      throw new LocalExecutionError('PROJECT_TOO_LARGE', '隔离副本上限为 256 MiB，单文件上限为 32 MiB。');
    }
    const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const same = (current: Stats) => current.isFile() && current.dev === listed.dev && current.ino === listed.ino &&
        current.size === listed.size && current.mtimeMs === listed.mtimeMs && current.ctimeMs === listed.ctimeMs;
      if (!same(await handle.stat())) throw new LocalExecutionError('WORKSPACE_INVALID', '工作区文件在复制期间发生变化。');
      const data = Buffer.alloc(listed.size);
      const { bytesRead } = await handle.read(data, { position: 0 });
      if (bytesRead !== data.length || !same(await handle.stat())) {
        throw new LocalExecutionError('WORKSPACE_INVALID', '工作区文件在复制期间发生变化。');
      }
      await writeFile(target, data, { mode: listed.mode & 0o111 ? 0o755 : 0o644 });
    } finally {
      await handle.close();
    }
  }

  await copy(root, destination);
  if (workspaceIdentity(root) !== workspace.identity) throw new LocalExecutionError('WORKSPACE_INVALID', '本轮工作区已失效。');
}

export async function withProjectProcess<T>(workspace: WorkspaceSnapshot, command: string[], signal: AbortSignal,
  deadline: number, run: (process: ReturnType<typeof startContainer>, stop: () => void) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'pa-project-run-'));
  const name = 'personal-agent-project-' + randomUUID();
  let created = false;
  let cleanup: Promise<void> | undefined;
  const remove = () => cleanup ??= removeContainer(name);
  try {
    const source = join(await realpath(directory), 'source');
    await snapshot(workspace, source, signal);
    if (command[0] === '/usr/local/bin/node') {
      const script = join(source, command[2]);
      if (await realpath(script).catch(() => null) !== script || !(await lstat(script))?.isFile()) {
        throw new LocalExecutionError('PROJECT_SCRIPT_UNAVAILABLE', '隔离副本中找不到指定的普通脚本文件。');
      }
    }
    signal.throwIfAborted();
    const seconds = Math.max(1, Math.floor((deadline - performance.now()) / 1000));
    created = true;
    await dockerCall(['create', '--pull=never', '--platform', 'linux/arm64', '--name', name, '--rm', '--interactive',
      '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--pids-limit', '128', '--log-driver', 'none',
      '--memory', '768m', '--cpus', '2', '--no-healthcheck', '--user', '1000:1000', '--workdir', '/workspace',
      '--tmpfs', '/workspace:rw,exec,nosuid,nodev,size=512m,uid=1000,gid=1000',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=96m,mode=1777', '--env', 'HOME=/tmp', '--env', 'CI=1',
      '--mount', `type=bind,src=${source},dst=/source,readonly,bind-recursive=disabled`, '--entrypoint', '/usr/bin/timeout', image,
      '-s', 'KILL', String(seconds), '/bin/sh', '-c', copyScript, 'personal-agent', ...command]);
    signal.throwIfAborted();
    const process = startContainer(name);
    const stop = () => { void remove().catch(() => process.kill()); };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    try {
      return await run(process, stop);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  } finally {
    try {
      if (created) await remove();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  }
}

function startContainer(name: string) {
  return spawn(docker, [...prefix, 'start', '--attach', '--interactive', name], { env, stdio: 'pipe' });
}

async function removeContainer(name: string) {
  try {
    await dockerCall(['container', 'rm', '--force', name]);
  } catch (error) {
    if (String((error as { stderr?: unknown }).stderr).includes('No such container: ' + name)) return;
    // The daemon may already be removing a naturally exited --rm container.
    for (let i = 0; i < 4; i++) {
      const listed = await dockerCall(['container', 'ls', '--all', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'])
        .catch(() => undefined);
      if (listed && !listed.stdout.split(/\r?\n/).includes(name)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new LocalExecutionError('PROJECT_CLEANUP_UNCONFIRMED', '无法确认隔离容器已经回收。请检查 Docker Desktop。');
  }
}

export function projectCommand(tool: string, input: string): string[] | undefined {
  switch (tool) {
    case 'npm_test': return ['/usr/local/bin/npm', 'test'];
    case 'npm_build': return ['/usr/local/bin/npm', 'run', 'build'];
    case 'npm_script': return ['/usr/local/bin/npm', 'run', input];
    case 'node_script':
    case 'mcp_list':
    case 'mcp_call': return ['/usr/local/bin/node', '--', './' + input];
  }
}
