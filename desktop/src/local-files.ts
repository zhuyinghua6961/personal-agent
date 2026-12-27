import { redact } from './local-history';
import { randomUUID } from 'node:crypto';
import {
  accessSync, closeSync, constants, fchmodSync, fsyncSync, fstatSync, linkSync, lstatSync, openSync,
  readSync, opendirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { opendir, open, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type {
  ArtifactPreview, ExecutionTarget, FileCheckpoint, FileEntry, FileOutput, LocalArtifact, LocalFileAction, TargetResult,
  WorkspaceBrowseEntry, WorkspaceDirectoryListing,
} from '../../frontend/user/src/desktopLocal/contract';
import { LocalExecutionError, localFailure, type ExecutionPlan } from './local-execution';
import { extractLocalDocumentText, isSupportedDocumentPath } from './local-documents';
import { workspaceIdentity, type WorkspaceSnapshot } from './local-permissions';

const MAX_TEXT = 1024 * 1024;
const MAX_PREVIEW = 20 * 1024 * 1024;
const MAX_RESULTS = 200;
const MAX_VISITED = 10000;
const MAX_DEPTH = 32;
const MAX_DELETE_TARGETS = 20;
const MAX_DELETE_ENTRIES = 1000;

function fail(code: string, message: string): never {
  throw new LocalExecutionError(code, message);
}

function inputText(value: unknown, label: string, limit: number, empty = false): string {
  if (typeof value !== 'string' || value.length > limit || (!empty && !value.trim())) {
    fail('INVALID', `${label}须为${empty ? '' : '非空且'}最多 ${limit} 个字符的文本。`);
  }
  return value;
}

function filePath(value: unknown): string {
  const raw = inputText(value, '路径', 4096);
  const parts = process.platform === 'win32' ? raw.split(/[\\/]/) : raw.split('/');
  if (raw.includes('\0')) fail('INVALID', '路径包含无效字符。');
  if (process.platform === 'win32') {
    // Reject device namespaces, drive-relative paths, streams and names Win32 silently normalizes.
    const local = raw.replace(/^[a-z]:[\\/]/i, '');
    if (raw.startsWith('\\\\?\\') || raw.startsWith('\\\\.\\') || local.includes(':') ||
      (/^[\\/]/.test(raw) && !/^[\\/]{2}[^\\/]/.test(raw)) ||
      parts.some((part) => part !== '.' && part !== '..' && /[. ]$|^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
      fail('INVALID', '路径包含不支持的 Windows 设备名、数据流或保留名称。');
    }
  }
  return raw;
}

export function parseFileAction(raw: unknown): LocalFileAction {
  if (!raw || typeof raw !== 'object') fail('INVALID', '文件操作参数无效。');
  const input = raw as Record<string, unknown>;
  if (input.kind === 'delete') {
    if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > MAX_DELETE_TARGETS ||
      typeof input.recursive !== 'boolean') fail('INVALID', `请选择 1 至 ${MAX_DELETE_TARGETS} 个删除目标。`);
    return { kind: 'delete', paths: input.paths.map(filePath), recursive: input.recursive };
  }
  const requested = filePath(input.path);
  switch (input.kind) {
    case 'list':
    case 'read': return { kind: input.kind, path: requested };
    case 'search': return { kind: 'search', path: requested, query: inputText(input.query, '文件名', 256).trim() };
    case 'create':
    case 'overwrite': {
      const encoding = input.encoding;
      if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'base64') fail('INVALID', '文件编码无效。');
      const content = inputText(input.content, '内容', encoding === 'base64' ? Math.ceil(MAX_TEXT / 3) * 4 : MAX_TEXT, true);
      if (encoding === 'base64' && (content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content))) {
        fail('INVALID', '文件内容须为有效的 Base64。');
      }
      return { kind: input.kind, path: requested, content, encoding };
    }
    case 'modify': return { kind: 'modify', path: requested, content: inputText(input.content, '替换为', MAX_TEXT, true),
      find: inputText(input.find, '原文', MAX_TEXT, true) || fail('INVALID', '请输入要替换的原文。') };
    default: return fail('INVALID', '未知的文件操作。');
  }
}

function absolute(workspace: WorkspaceSnapshot, requested: string): string {
  if (path.isAbsolute(requested)) return requested;
  if (!workspace.path) return fail('NO_WORKSPACE', '本轮未绑定工作区，请输入绝对路径。');
  if (workspace.identity && workspaceIdentity(workspace.path) !== workspace.identity) {
    return fail('TARGET_CHANGED', '本轮工作区已移动或被替换，请使用绝对路径，或在重新绑定后开始新轮次。');
  }
  // Keep traversal segments for the filesystem to resolve, including a link followed by '..'.
  return workspace.path.endsWith(path.sep) ? workspace.path + requested : workspace.path + path.sep + requested;
}

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function stamp(stat: BigIntStats): string {
  return `${identity(stat)}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// Publishing via rename or link can update ctime but preserves these fields.
function publishedVersion(stat: BigIntStats): string {
  return `${identity(stat)}:${stat.mode}:${stat.size}:${stat.mtimeNs}`;
}

export function reconcileFile(checkpoint: FileCheckpoint): 'applied' | 'unchanged' | 'unknown' {
  try {
    if (workspaceIdentity(path.dirname(checkpoint.path)) !== checkpoint.parentId) return 'unknown';
    const visible = maybeStat(checkpoint.path);
    if (checkpoint.kind === 'delete' && !visible) return 'applied';
    if (visible && checkpoint.staged?.version === publishedVersion(visible)) return 'applied';
    if ((visible && stamp(visible)) === checkpoint.before) return 'unchanged';
  } catch {
    // A filesystem error cannot establish whether the write was published.
  }
  return 'unknown';
}

export function cleanRecoveredStage(checkpoint: FileCheckpoint) {
  const staged = checkpoint.staged;
  if (!staged) return;
  const stat = maybeStat(staged.path);
  if (!stat) return;
  const parent = path.dirname(checkpoint.path);
  if (path.dirname(staged.path) !== parent || !/^\.personal-agent-[0-9a-f-]{36}\.tmp$/.test(path.basename(staged.path)) ||
      workspaceIdentity(parent) !== checkpoint.parentId || identity(stat) !== staged.identity) changed();
  unlinkSync(staged.path);
}

function maybeStat(target: string): BigIntStats | undefined {
  try {
    return lstatSync(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function changed(): never {
  return fail('TARGET_CHANGED', '实际目标或内容已变化。请核对路径和文件后重新发起操作。');
}

function targetInfo(requested: string, actual: string, effect: string): ExecutionTarget {
  return { path: actual, requested: requested === actual ? undefined : requested, effect };
}

async function readBytes(target: string, limit: number, signal?: AbortSignal, artifact?: string) {
  signal?.throwIfAborted();
  const initial = await stat(target, { bigint: true });
  if (!initial.isFile()) fail('NOT_FILE', '只支持读取普通文件。');
  const handle = await open(target, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || identity(initial) !== identity(current) ||
      (artifact && artifact !== identity(current))) changed();
    const size = Math.min(Number(current.size), limit);
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    if (stamp(current) !== stamp(await handle.stat({ bigint: true }))) changed();
    return { bytes: bytes.subarray(0, offset), truncated: current.size > BigInt(limit), identity: identity(current) };
  } finally {
    await handle.close();
  }
}

function decodeText(bytes: Buffer, truncated = false) {
  if (bytes.includes(0)) fail('BINARY_FILE', '文件包含二进制数据，请使用系统应用打开。');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: truncated });
  } catch {
    return fail('INVALID_ENCODING', '无法按 UTF-8 读取此文件。');
  }
}

async function browse(root: string, query: string, signal: AbortSignal): Promise<FileOutput> {
  const entries: FileEntry[] = [];
  const queue = [{ directory: root, depth: 0 }];
  let visited = 0;
  let inaccessible = 0;
  let truncated = false;
  for (const { directory, depth } of queue) {
    signal.throwIfAborted();
    try {
      // Symlinks can be listed, but search never recurses through them.
      if (depth && (await realpath(directory)) !== directory) {
        inaccessible++;
        continue;
      }
      for await (const entry of await opendir(directory)) {
        signal.throwIfAborted();
        if (++visited > MAX_VISITED || entries.length >= MAX_RESULTS) { truncated = true; break; }
        const child = path.join(directory, entry.name);
        const kind = entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other';
        if (!query || entry.name.toLowerCase().includes(query)) entries.push({ path: child, kind });
        if (query && kind === 'directory') {
          if (depth < MAX_DEPTH) queue.push({ directory: child, depth: depth + 1 });
          else truncated = true;
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!depth) throw error;
      inaccessible++;
    }
    if (visited > MAX_VISITED || entries.length >= MAX_RESULTS) {
      if (queue.at(-1)?.directory !== directory) truncated = true;
      break;
    }
  }
  return { entries, path: root, truncated, inaccessible };
}

type WriteTarget = { actual: string; parent: string; parentId: string; version?: string; mode?: bigint };

function writeTarget(requested: string, create: boolean): WriteTarget {
  const leaf = path.basename(requested);
  if (leaf === '.' || leaf === '..' || !leaf || directorySyntax(requested)) fail('NOT_FILE', '请输入普通文件的路径。');
  const named = maybeStat(requested);
  if (create && named) fail('EEXIST', '目标已存在。请选择修改或覆盖。');
  const actual = create ? path.join(realpathSync.native(path.dirname(requested)), path.basename(requested))
    : realpathSync.native(requested);
  const target = maybeStat(actual);
  if (target && create) fail('EEXIST', '目标已存在。请选择修改或覆盖。');
  if (!create && !target) changed();
  if (target && !target.isFile()) fail('NOT_FILE', '只支持修改或覆盖普通文件。');
  const parent = path.dirname(actual);
  const parentStat = lstatSync(parent, { bigint: true });
  if (!parentStat.isDirectory()) changed();
  return { actual, parent, parentId: identity(parentStat), version: target && stamp(target), mode: target?.mode };
}

function prepareWrite(action: Extract<LocalFileAction, { content: string }>, requested: string,
  output?: () => string): ExecutionPlan {
  const create = action.kind === 'create';
  const bound = writeTarget(requested, create);
  const { actual, parent, parentId, version, mode } = bound;
  const checkpoint: FileCheckpoint = { kind: 'write', path: actual, parentId, before: version };
  function validate() {
    const current = writeTarget(requested, create);
    if (current.actual !== actual || current.parentId !== parentId || current.version !== version) changed();
  }

  return {
    effects: [{ kind: 'write', path: actual }],
    targets: [targetInfo(requested, actual, create ? '新建文件' : action.kind === 'modify' ? '替换唯一匹配的文本' : '替换文件的全部内容')],
    validate,
    checkpoint,
    execute(signal, persist) {
      let staging: string | undefined;
      let stagedIdentity: string | undefined;
      let committed = false;
      let publishing = false;
      let unknown = false;
      let artifact: LocalArtifact | undefined;
      let failure: ReturnType<typeof localFailure> | undefined;
      try {
        signal.throwIfAborted();
        validate();
        if (!create) accessSync(actual, constants.W_OK);
        let content = output ? output() : action.content;
        if (action.kind === 'modify') {
          const existing = openSync(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
          try {
            const current = fstatSync(existing, { bigint: true });
            if (stamp(current) !== version) changed();
            if (current.size > BigInt(MAX_TEXT)) fail('TOO_LARGE', '原文件超出文本修改大小限制。');
            const bytes = Buffer.alloc(Number(current.size));
            const read = readSync(existing, bytes, 0, bytes.length, 0);
            if (read !== bytes.length || stamp(fstatSync(existing, { bigint: true })) !== version) changed();
            const original = decodeText(bytes);
            const start = original.indexOf(action.find);
            if (start < 0 || original.indexOf(action.find, start + 1) !== -1) fail('MATCH_COUNT', '原文须在文件中恰好出现一次。');
            content = original.slice(0, start) + content + original.slice(start + action.find.length);
          } finally {
            closeSync(existing);
          }
        }
        const bytes = Buffer.from(content, action.kind === 'modify' ? 'utf8' : action.encoding);
        if (bytes.length > MAX_TEXT) fail('TOO_LARGE', '文件内容超出 1 MiB 写入限制。');
        const temporary = path.join(parent, `.personal-agent-${randomUUID()}.tmp`);
        const fd = openSync(temporary, 'wx', 0o600);
        staging = temporary;
        try {
          stagedIdentity = identity(fstatSync(fd, { bigint: true }));
          persist({ ...checkpoint, staged: { path: temporary, identity: stagedIdentity } });
          writeFileSync(fd, bytes);
          if (mode !== undefined && process.platform !== 'win32') fchmodSync(fd, Number(mode & 0o777n));
          fsyncSync(fd);
          persist({ ...checkpoint, staged: { path: temporary, identity: stagedIdentity, version: publishedVersion(fstatSync(fd, { bigint: true })) } });
        } finally {
          closeSync(fd);
        }
        signal.throwIfAborted();
        validate();
        if (identity(lstatSync(staging, { bigint: true })) !== stagedIdentity) changed();
        publishing = true;
        if (create) {
          // link() publishes a completed file without ever overwriting an existing directory entry.
          linkSync(staging, actual);
        } else {
          // rename() replaces just this validated destination entry. It never follows a leaf link.
          renameSync(staging, actual);
          staging = undefined;
        }
        committed = true;
      } catch (error) {
        failure = localFailure(error);
        if (publishing) {
          try {
            const visible = maybeStat(actual);
            committed = !!visible && identity(visible) === stagedIdentity;
            unknown = !committed && (visible && stamp(visible)) !== version;
          } catch {
            unknown = true;
          }
        }
      }
      if (committed && stagedIdentity) artifact = { path: actual, name: path.basename(actual), identity: stagedIdentity };
      if (staging) {
        try {
          if (workspaceIdentity(parent) !== parentId || identity(lstatSync(staging, { bigint: true })) !== stagedIdentity) changed();
          unlinkSync(staging);
        } catch (error) {
          failure = { code: 'CLEANUP_FAILED', message: `${failure ? failure.message + ' ' : ''}无法确认暂存文件已清理。${localFailure(error).message}` };
        }
      }
      const change = committed && action.kind === 'modify' ? {
        before: redact(action.find), after: redact(action.content),
      } : undefined;
      const changeLimit = 4096;
      return { change: change && { before: change.before.slice(0, changeLimit), after: change.after.slice(0, changeLimit),
        truncated: change.before.length > changeLimit || change.after.length > changeLimit },
        results: [{ path: actual, effect: committed ? 'written' : unknown || failure?.code === 'CLEANUP_FAILED' ? 'unknown' : 'unchanged',
        ...failure }], artifacts: artifact ? [artifact] : [] };
    },
  };
}

type DeleteEntry = { path: string; identity: string; version: string; directory: boolean; parentId: string };

function directorySyntax(requested: string): boolean {
  return requested.endsWith(path.sep) || (process.platform === 'win32' && requested.endsWith('/'));
}

function deletionTarget(requested: string, recursive: boolean, budget: { remaining: number }, signal: AbortSignal) {
  const parent = realpathSync.native(path.dirname(requested));
  const actual = path.join(parent, path.basename(requested));
  if (actual === path.parse(actual).root) fail('INVALID', '不能删除文件系统根目录。');
  const root = lstatSync(actual, { bigint: true });
  if (directorySyntax(requested) && !root.isDirectory()) fail('ENOTDIR', '目录路径不能指向普通文件或链接。');
  const entries: DeleteEntry[] = [];

  function collect(target: string, info: BigIntStats, parentId: string, depth: number) {
    signal.throwIfAborted();
    if (--budget.remaining < 0 || depth > MAX_DEPTH) fail('TOO_MANY', '删除范围超出限制，请拆成更小的操作。');
    const directory = info.isDirectory();
    const key = identity(info);
    if (directory) {
      if (info.dev !== root.dev || realpathSync.native(target) !== target) changed();
      // Read at most the remaining budget plus one, including on very large directories.
      const dir = opendirSync(target);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          if (!recursive) fail('NOT_EMPTY', '目录非空。请选择同时删除目录内容。');
          const child = path.join(target, entry.name);
          collect(child, lstatSync(child, { bigint: true }), key, depth + 1);
        }
      } finally {
        dir.closeSync();
      }
    }
    entries.push({ path: target, version: stamp(info), identity: key, parentId, directory });
  }

  collect(actual, root, identity(lstatSync(parent, { bigint: true })), 0);
  return { requested, actual, entries, directory: root.isDirectory(), link: root.isSymbolicLink() };
}

function prepareDelete(requested: string[], recursive: boolean, signal: AbortSignal): ExecutionPlan {
  const budget = { remaining: MAX_DELETE_ENTRIES };
  const targets = requested.map((item) => deletionTarget(item, recursive, budget, signal));
  for (const target of targets) {
    if (targets.some((other) => other !== target && other.entries.some((entry) => entry.path === target.actual))) {
      fail('OVERLAP', '删除目标有重复或相互包含，请只选择一次。');
    }
  }
  function validate() {
    const remaining = { remaining: MAX_DELETE_ENTRIES };
    for (const target of targets) {
      const current = deletionTarget(target.requested, recursive, remaining, signal);
      const before = new Map(target.entries.map((entry) => [entry.path, entry]));
      if (current.actual !== target.actual || current.entries.length !== before.size ||
        current.entries.some((entry) => entry.version !== before.get(entry.path)?.version ||
          entry.parentId !== before.get(entry.path)?.parentId)) changed();
    }
  }
  const leaf = targets.length === 1 && targets[0].entries.length === 1 ? targets[0].entries[0] : undefined;
  return {
    checkpoint: leaf && { kind: 'delete', path: leaf.path, parentId: leaf.parentId, before: leaf.version },
    effects: targets.map(({ actual }) => ({ kind: 'delete', path: actual })),
    targets: targets.map(({ requested: before, actual, entries, directory, link }) =>
      targetInfo(before, actual, directory ? `删除目录（含目录本身共 ${entries.length} 项）` : link ? '删除链接本身' : '删除文件')),
    validate,
    execute(executionSignal) {
      const results: TargetResult[] = [];
      // Track inode changes from removing another name of a hard-linked file.
      const operated = new Set<string>();
      for (const { actual, entries } of targets) {
        let completed = 0;
        try {
          for (const entry of entries) {
            executionSignal.throwIfAborted();
            const info = lstatSync(entry.path, { bigint: true });
            const parent = path.dirname(entry.path);
            const checkVersion = !(entry.directory && completed) && !operated.has(entry.identity);
            if (workspaceIdentity(parent) !== entry.parentId || identity(info) !== entry.identity ||
              (checkVersion && stamp(info) !== entry.version)) changed();
            if (entry.directory) rmdirSync(entry.path);
            else unlinkSync(entry.path);
            operated.add(entry.identity);
            completed++;
          }
          results.push({ path: actual, effect: 'deleted', completed });
        } catch (error) {
          results.push({ path: actual, effect: completed ? 'partial' : executionSignal.aborted ? 'skipped' : 'unchanged', completed, ...localFailure(error) });
        }
      }
      return { results };
    },
  };
}

export function requestedTargets(action: LocalFileAction): ExecutionTarget[] {
  return (action.kind === 'delete' ? action.paths : [action.path]).map((path) => ({ path, effect: action.kind }));
}

export function prepareCommandSave(workspace: WorkspaceSnapshot, action: { kind: 'create' | 'overwrite'; path: string },
  output: () => string): ExecutionPlan {
  return prepareWrite({ ...action, content: '' }, absolute(workspace, action.path), output);
}

export async function prepareFile(workspace: WorkspaceSnapshot, action: LocalFileAction, signal: AbortSignal): Promise<ExecutionPlan> {
  signal.throwIfAborted();
  if (action.kind === 'delete') return prepareDelete(action.paths.map((item) => absolute(workspace, item)), action.recursive, signal);
  const requested = absolute(workspace, action.path);
  if ('content' in action) return prepareWrite(action, requested);
  const actual = await realpath(requested);
  return {
    effects: [{ kind: 'read', path: actual }],
    targets: [targetInfo(requested, actual, action.kind === 'read' ? '读取文件' : action.kind === 'search' ? '按文件名查找' : '列出目录')],
    validate() {},
    async execute(executionSignal) {
      try {
        if (action.kind !== 'read') {
          return { output: await browse(actual, action.kind === 'search' ? action.query.toLowerCase() : '', executionSignal),
            results: [{ path: actual, effect: 'read' }] };
        }
        if (isSupportedDocumentPath(actual)) {
          const { bytes, truncated: fileTooLarge, identity } = await readBytes(actual, MAX_PREVIEW, executionSignal);
          if (fileTooLarge) fail('TOO_LARGE', '文档超过 20 MiB 读取限制。');
          const extracted = await extractLocalDocumentText(actual, bytes, MAX_TEXT, executionSignal);
          return { output: { path: actual, text: extracted.text, truncated: extracted.truncated },
            results: [{ path: actual, effect: 'read' }],
            artifacts: [{ path: actual, name: path.basename(actual), identity }] };
        }
        const { bytes, truncated, identity } = await readBytes(actual, MAX_TEXT, executionSignal);
        return { output: { path: actual, text: decodeText(bytes, truncated), truncated },
          results: [{ path: actual, effect: 'read' }],
          artifacts: [{ path: actual, name: path.basename(actual), identity }] };
      } catch (error) {
        return { results: [{ path: actual, effect: 'unchanged', ...localFailure(error) }] };
      }
    },
  };
}

export async function checkArtifact(artifact: LocalArtifact, opening = false) {
  const actual = await realpath(artifact.path);
  const info = await stat(actual, { bigint: true });
  if (actual !== artifact.path || identity(info) !== artifact.identity || !info.isFile()) {
    fail('ARTIFACT_CHANGED', '原产物已移动或原位置已被其他文件替换。');
  }
  if (opening && ((process.platform !== 'win32' && (info.mode & 0o111n) !== 0n) ||
    /\.(app|exe|msi|msix|com|bat|cmd|ps1|sh|command|scr|lnk|url|desktop|hta|reg|vbs|js|jse|wsf|wsh)$/i.test(actual))) {
    fail('EXECUTABLE', '此文件可能由系统执行。可定位文件后自行处理。');
  }
  await using handle = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  if (identity(await handle.stat({ bigint: true })) !== artifact.identity) changed();
}

const previewMime: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

export async function previewArtifact(artifact: LocalArtifact) {
  await checkArtifact(artifact);
  const mime = previewMime[path.extname(artifact.path).toLowerCase()] ?? 'text/plain';
  const { bytes, truncated } = await readBytes(artifact.path, mime === 'text/plain' ? MAX_TEXT : MAX_PREVIEW, undefined, artifact.identity);
  if (truncated) fail('TOO_LARGE', '文件超出预览大小限制，请使用系统应用打开。');
  if (mime === 'text/plain') decodeText(bytes);
  return { name: artifact.name, mime, bytes: new Uint8Array(bytes) };
}

export async function resolveInsideWorkspace(workspacePath: string | null, relativePath = '.'): Promise<{
  rootReal: string;
  targetReal: string;
  relative: string;
}> {
  if (!workspacePath) fail('NO_WORKSPACE', '当前项目尚未绑定工作区目录。');
  const trimmed = relativePath.trim();
  const normalizedInput = trimmed === '' || trimmed === '.' ? '.' : filePath(trimmed);
  if (normalizedInput !== '.' && path.isAbsolute(normalizedInput)) {
    fail('OUTSIDE_WORKSPACE', '仅可浏览当前工作区目录内的文件。');
  }
  const rootReal = await realpath(workspacePath);
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) fail('NOT_DIRECTORY', '绑定的工作区路径不是目录。');
  const candidate = normalizedInput === '.' ? rootReal : path.join(rootReal, normalizedInput);
  const targetReal = await realpath(candidate);
  const rel = path.relative(rootReal, targetReal);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    fail('OUTSIDE_WORKSPACE', '仅可浏览当前工作区目录内的文件。');
  }
  return {
    rootReal,
    targetReal,
    relative: rel ? rel.split(path.sep).join('/') : '.',
  };
}

export async function listWorkspaceDirectory(workspacePath: string | null, relativePath = '.'): Promise<WorkspaceDirectoryListing> {
  const { targetReal, relative } = await resolveInsideWorkspace(workspacePath, relativePath);
  const info = await stat(targetReal);
  if (!info.isDirectory()) fail('NOT_DIRECTORY', '目标路径不是目录。');
  const entries: WorkspaceBrowseEntry[] = [];
  let truncated = false;
  const dir = await opendir(targetReal);
  try {
    for await (const dirent of dir) {
      if (entries.length >= MAX_RESULTS) {
        truncated = true;
        break;
      }
      const childPath = path.join(targetReal, dirent.name);
      const relPath = relative === '.' ? dirent.name : `${relative}/${dirent.name}`;
      let kind: WorkspaceBrowseEntry['kind'] = 'other';
      let size: number | undefined;
      let mtimeMs: number | undefined;
      try {
        const linfo = lstatSync(childPath);
        if (linfo.isSymbolicLink()) {
          kind = 'link';
        } else if (linfo.isDirectory()) {
          kind = 'directory';
          mtimeMs = linfo.mtimeMs;
        } else if (linfo.isFile()) {
          kind = 'file';
          size = linfo.size;
          mtimeMs = linfo.mtimeMs;
        }
      } catch {
        kind = 'other';
      }
      entries.push({ name: dirent.name, path: relPath, kind, ...(size !== undefined && { size }), ...(mtimeMs !== undefined && { mtimeMs }) });
    }
  } finally {
    await dir.close().catch(() => {});
  }
  entries.sort((a, b) => {
    const aDir = a.kind === 'directory' ? 0 : 1;
    const bDir = b.kind === 'directory' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  });
  return { path: relative, entries, truncated };
}

export async function previewWorkspaceFile(workspacePath: string | null, relativePath: string): Promise<ArtifactPreview> {
  const { targetReal } = await resolveInsideWorkspace(workspacePath, relativePath);
  const info = await stat(targetReal, { bigint: true });
  if (!info.isFile()) fail('NOT_FILE', '仅支持预览单个文件。');
  const fileIdentity = identity(info);
  const name = path.basename(targetReal);
  const ext = path.extname(targetReal).toLowerCase();
  const knownMime = previewMime[ext];
  if (knownMime) {
    const { bytes, truncated } = await readBytes(targetReal, MAX_PREVIEW, undefined, fileIdentity);
    if (truncated) fail('TOO_LARGE', '文件超出预览大小限制，请使用系统应用打开。');
    return { name, mime: knownMime, bytes: new Uint8Array(bytes) };
  }
  if (isSupportedDocumentPath(targetReal)) {
    const { bytes, truncated } = await readBytes(targetReal, MAX_PREVIEW, undefined, fileIdentity);
    if (truncated) fail('TOO_LARGE', '文档超过 20 MiB 预览限制，请使用系统应用打开。');
    const extracted = await extractLocalDocumentText(targetReal, bytes, MAX_TEXT, new AbortController().signal);
    return { name, mime: 'text/plain', bytes: new TextEncoder().encode(extracted.text) };
  }
  const { bytes, truncated } = await readBytes(targetReal, MAX_TEXT, undefined, fileIdentity);
  if (truncated) fail('TOO_LARGE', '文件超出 1 MiB 文本预览限制，请使用系统应用打开。');
  decodeText(bytes);
  return { name, mime: 'text/plain', bytes: new Uint8Array(bytes) };
}
