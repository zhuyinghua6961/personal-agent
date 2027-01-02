export type LocalWebSource = { url: string; title: string; kind?: 'page_body' | 'search_summary';
  fetchedAt?: string; clipped?: boolean; excerpted?: boolean; snapshotId?: string; captureMethod?: 'desktop_browser' };
export type LocalBrowserSnapshot = LocalWebSource & { text: string; submittedInFull?: boolean; submittedExcerpts?: string[] };
export type LocalBrowserSnapshotRequest = TurnScope & { snapshotId: string };

export type BrowserAddressZone = 'public' | 'loopback' | 'private';
export type BrowserConsoleEntry = {
  id: number;
  level: 'warning' | 'error';
  message: string;
  source?: string;
  line?: number;
  at: string;
};
export type BrowserPendingPrivateApproval = {
  origin: string;
  url: string;
};
export type BrowserPendingTakeover = {
  sessionId: string;
  turnId: string;
  callId: string;
  url: string;
  reason: 'login_required' | 'no_text';
  expiresAt: string;
};
export type BrowserExpiredTakeover = {
  sessionId: string;
  turnId: string;
  url: string;
  expiredAt: string;
};
export type LocalBrowserPageConsoleEntry = {
  level: 'warning' | 'error';
  message: string;
  source?: string;
  line?: number;
};
export type LocalBrowserPageContext = {
  url: string;
  title: string;
  zone: BrowserAddressZone;
  text: string;
  clipped: boolean;
  capturedAt: string;
  consoleErrors: LocalBrowserPageConsoleEntry[];
};
export type LocalBrowserCapturedContext = {
  page: LocalBrowserPageContext;
  screenshot?: {
    mime: 'image/jpeg';
    bytes: Uint8Array;
    thumbnailDataUrl: string;
  };
};
export type LocalAttachedBrowserPageSummary = {
  url: string;
  title: string;
  zone: BrowserAddressZone;
  consoleErrorCount: number;
  hasScreenshot: boolean;
};
export type LocalBrowserSnapshotImage = {
  mime: string;
  bytes: Uint8Array;
};
export type LocalInteractiveBrowserBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};
export type LocalInteractiveBrowserAction =
  | 'back'
  | 'forward'
  | 'reload'
  | 'stop'
  | 'popout'
  | 'dock'
  | 'clear-site'
  | 'clear-all'
  | 'clear-console'
  | 'open-external';
export type LocalInteractiveBrowserState = {
  status: 'idle' | 'loading' | 'ready' | 'error';
  mode: 'sidebar' | 'popout';
  url: string;
  title: string;
  zone?: BrowserAddressZone;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  error?: string;
  stillFrame?: string;
  allowedPrivateOrigins: string[];
  pendingPrivateApproval?: BrowserPendingPrivateApproval;
  pendingTakeover?: BrowserPendingTakeover;
  expiredTakeover?: BrowserExpiredTakeover;
  consoleErrors: BrowserConsoleEntry[];
};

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
  cloudSessionId?: string;
  lastActiveAt?: string;
};

export type LocalTurn = {
  id: string;
  workspacePath: string | null;
  instructions: string;
  createdAt: string;
  cancelled: boolean;
  modelRun?: LocalModelStatus;
  modelAttempts?: LocalModelStatus[];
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
  modelCatalog(): Promise<LocalResult<LocalModelCatalog>>;
  startModel(input: LocalModelInvocation): Promise<LocalResult<LocalView>>;
  onModelChange(listener: (scope: TurnScope) => void): () => void;
  onModelProgress(listener: (progress: LocalModelProgress) => void): () => void;
  load(): Promise<LocalResult<LocalView>>;
  update(action: LocalAction): Promise<LocalResult<LocalView>>;
  openWorkspace?(): Promise<LocalResult<LocalView | null>>;
  pickWorkspace(projectId: string): Promise<LocalResult<LocalView | null>>;
  workspaceStatus(projectId: string): Promise<LocalResult<WorkspaceStatus>>;
  runFile(input: FileInvocation): Promise<LocalResult<FileResponse>>;
  decideFile(input: FileDecision): Promise<LocalResult<FileResponse>>;
  commandCapability(scope: TurnScope): Promise<LocalResult<CommandCapability>>;
  runCommand(input: CommandInvocation): Promise<LocalResult<LocalExecution>>;
  retryCommand(input: CommandRetry): Promise<LocalResult<LocalExecution>>;
  cancelTurn(scope: TurnScope): Promise<LocalResult<void>>;
  mcpConfirmations(scope: TurnScope): Promise<LocalResult<LocalMCPConfirmation[]>>;
  confirmMCP(input: TurnScope & { callId: string; decision: 'allow' | 'allow_conversation' | 'skip' }): Promise<LocalResult<void>>;
  browserSnapshot(input: LocalBrowserSnapshotRequest): Promise<LocalResult<LocalBrowserSnapshot>>;
  browserSnapshotImage?(input: LocalBrowserSnapshotRequest): Promise<LocalResult<LocalBrowserSnapshotImage | null>>;
  browserState?(): Promise<LocalResult<LocalInteractiveBrowserState>>;
  browserNavigate?(input: { url: string }): Promise<LocalResult<LocalInteractiveBrowserState>>;
  browserControl?(input: { action: LocalInteractiveBrowserAction }): Promise<LocalResult<LocalInteractiveBrowserState>>;
  browserApprovePrivate?(input: { origin: string; allow: boolean }): Promise<LocalResult<LocalInteractiveBrowserState>>;
  browserSyncLayout?(input: { visible: boolean; occluded: boolean; bounds?: LocalInteractiveBrowserBounds }): Promise<LocalResult<void>>;
  browserCaptureContext?(input: { includeScreenshot: boolean }): Promise<LocalResult<LocalBrowserCapturedContext>>;
  browserResolveTakeover?(input: { callId: string; action: 'submit' | 'skip' }): Promise<LocalResult<LocalInteractiveBrowserState>>;
  browserDismissExpiredTakeover?(): Promise<LocalResult<LocalInteractiveBrowserState>>;
  onBrowserState?(listener: (state: LocalInteractiveBrowserState) => void): () => void;
  artifact(input: ArtifactRequest): Promise<LocalResult<ArtifactPreview | null>>;
  workspaceBrowse?(input: { projectId: string; path?: string }): Promise<LocalResult<WorkspaceDirectoryListing>>;
  workspacePreview?(input: { projectId: string; path: string }): Promise<LocalResult<ArtifactPreview>>;
  workspaceReveal?(input: { projectId: string; path?: string }): Promise<LocalResult<void>>;
  onExecutionChange(listener: (sessionId: string) => void): () => void;
  executions(sessionId: string): Promise<LocalResult<LocalExecution[]>>;
}

export type LocalMCPConfirmation = { id: string; source: string; tool: string; target: string; arguments?: unknown };
export type LocalModelCatalog = {
  models: { id: string; name: string; providerName: string; vision?: boolean; thinking?: { modes?: string[]; efforts: string[] };
    billingQuote?: { version: string; currency: string; input: string; output: string } }[];
  skills: { id: string; version: string; name: string; description: string; inputHint: string }[];
  mcp: { id: string; name: string; enabled: boolean }[];
  visionAvailable?: boolean;
  localBrowserContext?: boolean;
  localImageAttachments?: boolean;
};
export type LocalClarificationQuestion = {
  id: string;
  prompt: string;
  required: boolean;
  options?: { id: string; label: string }[];
  recommended?: string;
  recommendationReason?: string;
};
export type LocalClarification = {
  rootTurnId: string;
  round: number;
  questions: LocalClarificationQuestion[];
  deferred?: boolean;
};
export type LocalClarificationAnswer = {
  questionId: string;
  optionId?: string;
  text?: string;
  skipped?: boolean;
};
export type LocalClarificationReply = {
  turnId: string;
  answers?: LocalClarificationAnswer[];
};
export type LocalModelState = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type LocalModelStatus = {
  id: string;
  modelId: string;
  status: LocalModelState;
  previousId?: string;
  message?: string;
  code?: string;
  startedAt?: string;
  finishedAt?: string;
  remoteTurnId?: string;
  webSources?: LocalWebSource[];
  attachedBrowserPage?: LocalAttachedBrowserPageSummary;
  clarification?: LocalClarification;
  clarificationReplyTo?: string;
};
export type LocalModelInvocation = TurnScope & {
  id: string;
  modelId: string;
  content?: string;
  skillId?: string;
  mcpConnectionId?: string;
  mcpMode?: 'off' | 'manual' | 'auto';
  mcpConnectionIds?: string[];
  billingQuoteVersion?: string;
  thinkingMode?: string;
  thinkingEffort?: string;
  previousId?: string;
  clarificationReply?: LocalClarificationReply;
  browserPage?: LocalBrowserPageContext;
  browserScreenshot?: {
    mime: 'image/jpeg' | 'image/png' | 'image/webp';
    bytes: Uint8Array;
    name?: string;
  };
};
export type LocalModelProgress = TurnScope & { attemptId: string; text: string };
export type TurnScope = { sessionId: string; turnId: string };

export type LocalFileAction =
  | { kind: 'list'; path: string }
  | { kind: 'search'; path: string; query: string }
  | { kind: 'read'; path: string }
  | { kind: 'create' | 'overwrite'; path: string; content: string; encoding?: 'utf8' | 'base64' }
  | { kind: 'modify'; path: string; find: string; content: string }
  | { kind: 'delete'; paths: string[]; recursive: boolean };

export type ExecutionKind = LocalFileAction['kind'] | 'command' | 'network' | 'model' | 'reasoning' | 'skills' | 'mcp';
export type ExecutionState = 'started' | 'pending' | 'allowed' | 'denied' | 'expired' | 'succeeded' | 'failed' | 'running' | 'stopping' | 'cancelled' | 'interrupted';
export type ExecutionTarget = { path: string; requested?: string; effect: string };
export type ExecutionEvent = {
  state: ExecutionState;
  at: string;
  message?: string;
  approval?: 'requested' | 'allow' | 'deny' | 'expired';
};
export type TargetResult = {
  path: string;
  effect: 'unchanged' | 'read' | 'written' | 'deleted' | 'skipped' | 'partial' | 'unknown';
  message?: string;
  code?: string;
  completed?: number;
};
export type FileChange = { before?: string; after: string; truncated: boolean };
export type ModelReference = { name: string; executionId?: string; clipped?: boolean };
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
  change?: FileChange;
  attemptId?: string;
  stepId?: string;
  modelCallId?: string;
  batchId?: string;
  batchIndex?: number;
  call?: {
    name: string;
    stage?: string;
    summary?: string;
    id?: string;
    executionId?: string;
    durationMs?: number;
    code?: string;
    result?: string;
    resultTruncated?: boolean;
    reused?: boolean;
    references?: ModelReference[];
    sources?: LocalWebSource[];
    usage?: Record<string, number>;
    shortenedToolResults?: string[];
  };
  checkpoint?: FileCheckpoint;
  command?: CommandRecord;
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
export type WorkspaceBrowseEntry = {
  name: string;
  path: string;
  kind: 'directory' | 'file' | 'link' | 'other';
  size?: number;
  mtimeMs?: number;
};
export type WorkspaceDirectoryListing = {
  path: string;
  entries: WorkspaceBrowseEntry[];
  truncated: boolean;
};

export type ProjectCommandTool = 'npm_test' | 'npm_build' | 'npm_script' | 'node_script' | 'mcp_list' | 'mcp_call';
export type CommandTool = 'read' | 'count' | 'uppercase' | 'match' | 'wait' | 'git_status' | 'git_diff' | 'rg' | 'probe' | 'date' | 'bash_readonly' | ProjectCommandTool;
export type CommandSpec = {
  tool: CommandTool;
  input: string;
  command?: string;
  label?: string;
  query?: string;
  mcp?: { name: string; arguments: Record<string, unknown> };
  save?: { kind: 'create' | 'overwrite'; path: string };
  deletePath?: string;
};
export type CommandInvocation = TurnScope & { id: string; spec: CommandSpec };
export type CommandRetry = TurnScope & { id: string; previousId: string };
export type CommandCapability = { available: true; cwd: string; projectUnavailable?: string; bashReadonly?: boolean; bashReadonlyUnavailable?: string } |
  { available: false; code: string; message: string };
export type CommandEnd = 'exited' | 'nonzero' | 'signalled' | 'launch-failed' | 'timeout' | 'cancelled' |
  'sandbox-blocked' | 'sandbox-unavailable' | 'workspace-invalid' | 'interrupted' | 'cleanup-unconfirmed';
export type CommandProcess = {
  executable: string;
  args: string[];
  inputPath?: string;
  cwd: string;
  isolatedCwd?: string;
  diagnostic?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutUtf8: boolean;
  stdoutRedacted?: boolean;
  exitCode: number | null;
  signal: number | null;
  end?: CommandEnd;
};
export type CommandRecord = {
  spec: CommandSpec;
  specRedacted?: boolean;
  process: CommandProcess;
  previousId?: string;
  processFromAttemptId?: string;
  steps: Partial<Record<'save' | 'delete', string>>;
};

export type FileCheckpoint = {
  kind: 'write' | 'delete';
  path: string;
  parentId: string;
  before?: string;
  staged?: { path: string; identity: string; version?: string };
};
