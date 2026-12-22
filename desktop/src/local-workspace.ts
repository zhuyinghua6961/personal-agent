import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import * as path from 'node:path';
import type { WorkspaceStatus } from '../../frontend/user/src/desktopLocal/contract';

export class LocalInputError extends Error {}

export function workspaceStatusMessage(status: WorkspaceStatus): string {
  switch (status) {
    case 'missing': return '目录不存在或已移动。';
    case 'not-directory': return '该路径已不是一个目录。';
    case 'permission-denied': return '系统拒绝访问该目录。';
    default: return '当前无法访问该目录。';
  }
}

function pathError(error: unknown): WorkspaceStatus {
  switch ((error as NodeJS.ErrnoException)?.code) {
    case 'ENOENT': return 'missing';
    case 'ENOTDIR': return 'not-directory';
    case 'EACCES':
    case 'EPERM': return 'permission-denied';
    default: return 'unavailable';
  }
}

export async function inspectWorkspace(directory: string | null): Promise<WorkspaceStatus> {
  if (directory === null) return 'unbound';
  try {
    if (!(await stat(directory)).isDirectory()) return 'not-directory';
    await access(directory, constants.R_OK | (process.platform === 'win32' ? 0 : constants.X_OK));
    return 'ready';
  } catch (error) {
    return pathError(error);
  }
}

export async function resolveWorkspace(selectedPath: string): Promise<string> {
  if (!path.isAbsolute(selectedPath)) throw new LocalInputError('请选择本机目录。');
  let directory: string;
  try {
    directory = await realpath(selectedPath);
  } catch (error) {
    throw new LocalInputError(workspaceStatusMessage(pathError(error)));
  }
  const status = await inspectWorkspace(directory);
  if (status !== 'ready') throw new LocalInputError(workspaceStatusMessage(status));
  return directory;
}
