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
  cancelled: boolean;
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

export type LocalResult<T> = { ok: true; value: T } | { ok: false; message: string; code?: string };

export interface DesktopLocalBridge {
  load(): Promise<LocalResult<LocalView>>;
  update(action: LocalAction): Promise<LocalResult<LocalView>>;
  pickWorkspace(projectId: string): Promise<LocalResult<LocalView | null>>;
  workspaceStatus(projectId: string): Promise<LocalResult<WorkspaceStatus>>;
  runFile(input: FileInvocation): Promise<LocalResult<FileResponse>>;
  decideFile(input: FileDecision): Promise<LocalResult<FileResponse>>;
  cancelTurn(scope: TurnScope): Promise<LocalResult<void>>;
  artifact(input: ArtifactRequest): Promise<LocalResult<ArtifactPreview | null>>;
  onExecutionChange(listener: (sessionId: string) => void): () => void;
  executions(sessionId: string): Promise<LocalResult<LocalExecution[]>>;
}

export type TurnScope = { sessionId: string; turnId: string };

export type LocalFileAction =
  | { kind: 'list'; path: string }
  | { kind: 'search'; path: string; query: string }
  | { kind: 'read'; path: string }
  | { kind: 'create' | 'overwrite'; path: string; content: string; encoding?: 'utf8' | 'base64' }
  | { kind: 'modify'; path: string; find: string; content: string }
  | { kind: 'delete'; paths: string[]; recursive: boolean };

export type ExecutionKind = LocalFileAction['kind'] | 'command' | 'network' | 'model' | 'skills' | 'mcp';
export type ExecutionState = 'started' | 'pending' | 'allowed' | 'denied' | 'expired' | 'succeeded' | 'failed';
export type ExecutionTarget = { path: string; requested?: string; effect: string };
export type ExecutionEvent = { state: ExecutionState; at: string; message?: string };
export type TargetResult = {
  path: string;
  effect: 'unchanged' | 'written' | 'deleted' | 'partial' | 'unknown';
  message?: string;
  code?: string;
  completed?: number;
};
export type LocalArtifact = { path: string; name: string; identity: string };
export type LocalExecution = TurnScope & {
  id: string;
  kind: ExecutionKind;
  state: ExecutionState;
  targets: ExecutionTarget[];
  events: ExecutionEvent[];
  results: TargetResult[];
  artifacts: LocalArtifact[];
  expiresAt?: number;
};
export type FileEntry = { path: string; kind: 'file' | 'directory' | 'link' | 'other' };
export type FileOutput =
  | { entries: FileEntry[]; path: string; truncated: boolean; inaccessible: number }
  | { text: string; path: string; truncated: boolean };
export type FileInvocation = TurnScope & { id: string; action: LocalFileAction };
export type FileDecision = TurnScope & { id: string; decision: 'allow' | 'deny' };
export type FileResponse = { execution: LocalExecution; output?: FileOutput; repeated?: boolean };
export type ArtifactRequest = TurnScope & { id: string; index: number; action: 'preview' | 'open' | 'reveal' };
export type ArtifactPreview = { name: string; mime: string; bytes: Uint8Array };
