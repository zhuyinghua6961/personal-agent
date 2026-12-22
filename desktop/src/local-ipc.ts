import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { LocalResult } from '../../frontend/user/src/desktopLocal/contract';
import { isAppUrl } from './config';
import { LocalStore } from './local-store';
import { inspectWorkspace, LocalInputError, resolveWorkspace } from './local-workspace';

export const LOCAL_PATH = '/desktop/local';

export function registerLocalIpc(fileName: string, mainWindow: () => BrowserWindow | null): () => void {
  let store: LocalStore | undefined;
  let picking = false;

  function allowed(event: IpcMainInvokeEvent, win: BrowserWindow | null): win is BrowserWindow {
    if (!win || win.isDestroyed() || win.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) return false;
    const frame = event.senderFrame;
    if (!frame?.url) return false;
    const url = new URL(frame.url);
    return isAppUrl(url) && url.pathname === LOCAL_PATH;
  }

  function handle<T>(channel: string, run: (data: LocalStore, input: unknown, window: BrowserWindow, event: IpcMainInvokeEvent) => T | Promise<T>) {
    ipcMain.handle('desktop:local-' + channel, async (event, input: unknown): Promise<LocalResult<T>> => {
      const win = mainWindow();
      if (!allowed(event, win)) throw new Error('FORBIDDEN');
      try {
        store ??= new LocalStore(fileName);
        return { ok: true, value: await run(store, input, win, event) };
      } catch (error) {
        if (error instanceof LocalInputError) return { ok: false, message: error.message };
        console.error('Desktop local operation failed:', channel, (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN');
        return { ok: false, message: '无法完成本地操作。请检查本机存储权限和可用空间后重试。' };
      }
    });
  }

  handle('load', (data) => data.view());
  handle('update', (data, action) => data.update(action));
  handle('workspace-status', (data, projectId) => inspectWorkspace(data.workspacePath(projectId)));
  handle('pick-workspace', async (data, projectId, win, event) => {
    if (picking) throw new LocalInputError('目录选择器已打开。');
    picking = true;
    try {
      const current = data.workspacePath(projectId);
      const status = await inspectWorkspace(current);
      if (!allowed(event, win)) return null;
      const result = await dialog.showOpenDialog(win, {
        title: '选择项目工作区',
        buttonLabel: '绑定工作区',
        defaultPath: current && status === 'ready' ? current : undefined,
        properties: ['openDirectory'],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const directory = await resolveWorkspace(result.filePaths[0]);
      return allowed(event, win) ? data.setWorkspace(projectId, directory) : null;
    } finally {
      picking = false;
    }
  });
  return () => {
    store?.close();
    store = undefined;
  };
}
