import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopLocalBridge, LocalAction } from '../../frontend/user/src/desktopLocal/contract';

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
    load: () => ipcRenderer.invoke('desktop:local-load'),
    update: (action: LocalAction) => ipcRenderer.invoke('desktop:local-update', action),
    pickWorkspace: (projectId: string) => ipcRenderer.invoke('desktop:local-pick-workspace', projectId),
    workspaceStatus: (projectId: string) => ipcRenderer.invoke('desktop:local-workspace-status', projectId),
  } satisfies DesktopLocalBridge);
}
