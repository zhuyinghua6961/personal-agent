export type LocalProject = {
  id: string;
  name: string;
  instructions: string;
  workspacePath: string | null;
  archived: boolean;
  sessions: LocalSession[];
};

export type LocalSession = {
  id: string;
  projectId: string;
  title: string;
  archived: boolean;
};

export type LocalTurn = {
  id: string;
  workspacePath: string | null;
  instructions: string;
  createdAt: string;
  messages: { id: string; role: 'user' | 'assistant'; content: string }[];
};

export type LocalView = {
  projects: LocalProject[];
  projectId: string | null;
  sessionId: string | null;
  turns: LocalTurn[];
};

export type WorkspaceStatus = 'unbound' | 'ready' | 'missing' | 'not-directory' | 'permission-denied' | 'unavailable';

export type LocalAction =
  | { type: 'create-project'; id: string; name: string; instructions: string }
  | { type: 'edit-project'; id: string; name: string; instructions: string }
  | { type: 'select-project' | 'archive-project' | 'restore-project' | 'unbind-workspace'; id: string }
  | { type: 'create-session'; id: string; projectId: string; title: string }
  | { type: 'rename-session'; id: string; title: string }
  | { type: 'select-session' | 'archive-session' | 'restore-session'; id: string }
  | { type: 'append-turn'; id: string; sessionId: string; content: string };

export type LocalResult<T> = { ok: true; value: T } | { ok: false; message: string };

export interface DesktopLocalBridge {
  load(): Promise<LocalResult<LocalView>>;
  update(action: LocalAction): Promise<LocalResult<LocalView>>;
  pickWorkspace(projectId: string): Promise<LocalResult<LocalView | null>>;
  workspaceStatus(projectId: string): Promise<LocalResult<WorkspaceStatus>>;
}
