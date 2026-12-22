import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

export type WorkspaceSnapshot = { path: string | null; identity: string | null };

export function workspaceIdentity(directory: string | null): string | null {
  if (!directory) return null;
  try {
    if (realpathSync.native(directory) !== directory) return null;
    const stat = lstatSync(directory, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

export type LocalEffect =
  | { kind: 'read' | 'write' | 'delete' | 'command'; path: string }
  | { kind: 'network' | 'model' | 'skills' | 'mcp' };

// Only the execution side supplies canonical effect paths. A command cwd is
// checked here without making any claim about the command's other effects.
export function defaultPermission(workspace: WorkspaceSnapshot, effect: LocalEffect): 'allow' | 'ask' | 'undecided' {
  if (effect.kind === 'delete') return 'ask';
  if (effect.kind !== 'write' && effect.kind !== 'command') return 'allow';
  if (workspace.path && workspace.identity && workspaceIdentity(workspace.path) === workspace.identity) {
    const rest = relative(workspace.path, effect.path);
    if (rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest)) return 'allow';
  }
  return effect.kind === 'command' ? 'undecided' : 'ask';
}
