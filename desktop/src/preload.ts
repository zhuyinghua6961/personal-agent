import { contextBridge, ipcRenderer } from 'electron';
import type {
  ArtifactRequest, CommandInvocation, CommandRetry, DesktopLocalBridge, FileDecision, FileInvocation,
  LocalAction, LocalBrowserSnapshotRequest, LocalInteractiveBrowserAction, LocalInteractiveBrowserBounds,
  LocalInteractiveBrowserState, LocalModelInvocation, LocalModelProgress, TurnScope,
} from '../../frontend/user/src/desktopLocal/contract';

export interface SetupState {
  serverOrigin: string;
  allowInsecureLoopbackTls: boolean;
  encryptionAvailable: boolean;
  hasExistingServer: boolean;
  platform: NodeJS.Platform;
  version: string;
}

export interface TestServerResult {
  ok: boolean;
  origin?: string;
  selfServiceEnabled?: boolean;
  message?: string;
}

export interface SaveServerResult {
  ok: boolean;
  message?: string;
}

contextBridge.exposeInMainWorld('personalAgentSetup', {
  getState: (): Promise<SetupState> => ipcRenderer.invoke('desktop:get-setup-state'),
  testServer: (payload: { serverOrigin: string; allowInsecureLoopbackTls: boolean }): Promise<TestServerResult> =>
    ipcRenderer.invoke('desktop:test-server', payload),
  saveServer: (payload: { serverOrigin: string; allowInsecureLoopbackTls: boolean }): Promise<SaveServerResult> =>
    ipcRenderer.invoke('desktop:save-server', payload),
  cancel: (): Promise<void> => ipcRenderer.invoke('desktop:cancel-setup'),
});

contextBridge.exposeInMainWorld('personalAgentUpdates', {
  getInit: (): Promise<unknown> => ipcRenderer.invoke('desktop:updates-init'),
  check: (): Promise<unknown> => ipcRenderer.invoke('desktop:updates-check'),
  saveFeedUrl: (feedUrl: string): Promise<{ ok: boolean; message?: string; feedUrl?: string }> =>
    ipcRenderer.invoke('desktop:updates-save-feed', feedUrl),
  startDownload: (): Promise<void> => ipcRenderer.invoke('desktop:updates-download'),
  pauseDownload: (): Promise<void> => ipcRenderer.invoke('desktop:updates-pause'),
  cancelDownload: (): Promise<void> => ipcRenderer.invoke('desktop:updates-cancel'),
  installUpdate: (): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('desktop:updates-install'),
  openExternalDownload: (): Promise<void> => ipcRenderer.invoke('desktop:updates-open-browser'),
  onStateChange: (listener: (state: unknown) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
    ipcRenderer.on('desktop:updates-state', wrapped);
    return () => ipcRenderer.removeListener('desktop:updates-state', wrapped);
  },
  onSwitchTab: (listener: (tab: string) => void): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, tab: string) => listener(tab);
    ipcRenderer.on('desktop:updates-tab', wrapped);
    return () => ipcRenderer.removeListener('desktop:updates-tab', wrapped);
  },
});

// Keep the local store bridge out of cloud routes and secondary windows.
if (process.isMainFrame && location.protocol === 'app:' && location.host === 'personal-agent' && location.pathname === '/desktop/local') {
  contextBridge.exposeInMainWorld('personalAgentLocal', {
    modelCatalog: () => ipcRenderer.invoke('desktop:local-model-catalog'),
    startModel: (input: LocalModelInvocation) => ipcRenderer.invoke('desktop:local-start-model', input),
    onModelProgress: (listener: (progress: LocalModelProgress) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, progress: LocalModelProgress) => listener(progress);
      ipcRenderer.on('desktop:local-model-progress', wrapped);
      return () => ipcRenderer.removeListener('desktop:local-model-progress', wrapped);
    },
    onModelChange: (listener: (scope: TurnScope) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, scope: TurnScope) => listener(scope);
      ipcRenderer.on('desktop:local-model-changed', wrapped);
      return () => ipcRenderer.removeListener('desktop:local-model-changed', wrapped);
    },
    load: () => ipcRenderer.invoke('desktop:local-load'),
    update: (action: LocalAction) => ipcRenderer.invoke('desktop:local-update', action),
    openWorkspace: () => ipcRenderer.invoke('desktop:local-open-workspace'),
    pickWorkspace: (projectId: string) => ipcRenderer.invoke('desktop:local-pick-workspace', projectId),
    workspaceStatus: (projectId: string) => ipcRenderer.invoke('desktop:local-workspace-status', projectId),
    runFile: (input: FileInvocation) => ipcRenderer.invoke('desktop:local-run-file', input),
    decideFile: (input: FileDecision) => ipcRenderer.invoke('desktop:local-decide-file', input),
    commandCapability: (input: TurnScope) => ipcRenderer.invoke('desktop:local-command-capability', input),
    runCommand: (input: CommandInvocation) => ipcRenderer.invoke('desktop:local-run-command', input),
    retryCommand: (input: CommandRetry) => ipcRenderer.invoke('desktop:local-retry-command', input),
    mcpConfirmations: (input: TurnScope) => ipcRenderer.invoke('desktop:local-mcp-confirmations', input),
    confirmMCP: (input: Parameters<DesktopLocalBridge['confirmMCP']>[0]) => ipcRenderer.invoke('desktop:local-mcp-confirm', input),
    cancelTurn: (input: TurnScope) => ipcRenderer.invoke('desktop:local-cancel-turn', input),
    browserSnapshot: (input: LocalBrowserSnapshotRequest) => ipcRenderer.invoke('desktop:local-browser-snapshot', input),
    browserSnapshotImage: (input: LocalBrowserSnapshotRequest) => ipcRenderer.invoke('desktop:local-browser-snapshot-image', input),
    browserState: () => ipcRenderer.invoke('desktop:local-browser-state'),
    browserNavigate: (input: { url: string }) => ipcRenderer.invoke('desktop:local-browser-navigate', input),
    browserControl: (input: { action: LocalInteractiveBrowserAction }) => ipcRenderer.invoke('desktop:local-browser-control', input),
    browserApprovePrivate: (input: { origin: string; allow: boolean }) => ipcRenderer.invoke('desktop:local-browser-approve-private', input),
    browserSyncLayout: (input: { visible: boolean; occluded: boolean; bounds?: LocalInteractiveBrowserBounds }) =>
      ipcRenderer.invoke('desktop:local-browser-sync-layout', input),
    browserCaptureContext: (input: { includeScreenshot: boolean }) => ipcRenderer.invoke('desktop:local-browser-capture-context', input),
    browserResolveTakeover: (input: { callId: string; action: 'submit' | 'skip' }) =>
      ipcRenderer.invoke('desktop:local-browser-resolve-takeover', input),
    browserDismissExpiredTakeover: () => ipcRenderer.invoke('desktop:local-browser-dismiss-expired-takeover'),
    onBrowserState: (listener: (state: LocalInteractiveBrowserState) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, state: LocalInteractiveBrowserState) => listener(state);
      ipcRenderer.on('desktop:local-browser-state', wrapped);
      return () => ipcRenderer.removeListener('desktop:local-browser-state', wrapped);
    },
    artifact: (input: ArtifactRequest) => ipcRenderer.invoke('desktop:local-artifact', input),
    workspaceBrowse: (input: { projectId: string; path?: string }) => ipcRenderer.invoke('desktop:local-workspace-browse', input),
    workspacePreview: (input: { projectId: string; path: string }) => ipcRenderer.invoke('desktop:local-workspace-preview', input),
    workspaceReveal: (input: { projectId: string; path?: string }) => ipcRenderer.invoke('desktop:local-workspace-reveal', input),
    executions: (sessionId: string) => ipcRenderer.invoke('desktop:local-executions', sessionId),
    onExecutionChange: (listener: (sessionId: string) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, sessionId: string) => listener(sessionId);
      ipcRenderer.on('desktop:local-execution-changed', wrapped);
      return () => ipcRenderer.removeListener('desktop:local-execution-changed', wrapped);
    },
  } satisfies DesktopLocalBridge);
}
