import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Menu, nativeImage, Tray } from 'electron';

export interface TrayCallbacks {
  toggleWindow: () => void;
  openSetup: () => void;
  openUpdates: (tab: 'updates' | 'changelog') => void;
  quit: () => void;
}

export interface TrayController {
  tray: Tray;
  setUpdateStatus: (label: string | null) => void;
}

export function createAppTray(assetsDir: string, callbacks: TrayCallbacks): TrayController | null {
  try {
    const isMac = process.platform === 'darwin';
    const iconFile = isMac ? 'tray-template.png' : 'tray-color.png';
    const iconPath = join(assetsDir, iconFile);
    if (!existsSync(iconPath)) {
      return null;
    }
    const image = nativeImage.createFromPath(iconPath);
    if (isMac) {
      image.setTemplateImage(true);
    }
    const tray = new Tray(image);
    const rebuildMenu = (statusLabel: string | null) => {
      tray.setToolTip(statusLabel ? `Personal Agent — ${statusLabel}` : 'Personal Agent');
      const contextMenu = Menu.buildFromTemplate([
        { label: '显示 / 隐藏窗口', click: callbacks.toggleWindow },
        { label: '切换服务器…', click: callbacks.openSetup },
        { type: 'separator' },
        {
          label: statusLabel ? `检查更新（${statusLabel}）` : '检查更新…',
          click: () => callbacks.openUpdates('updates'),
        },
        { label: '更新日志…', click: () => callbacks.openUpdates('changelog') },
        { type: 'separator' },
        { label: '退出 Personal Agent', click: callbacks.quit },
      ]);
      tray.setContextMenu(contextMenu);
    };
    rebuildMenu(null);
    if (!isMac) {
      tray.on('click', callbacks.toggleWindow);
    }
    return { tray, setUpdateStatus: rebuildMenu };
  } catch {
    // Some minimal Linux desktop environments lack system tray support.
    return null;
  }
}
