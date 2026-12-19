import { contextBridge, ipcRenderer } from 'electron';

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
