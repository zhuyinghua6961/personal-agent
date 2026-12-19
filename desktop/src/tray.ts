import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Menu, nativeImage, Tray } from 'electron';

export interface TrayCallbacks {
  toggleWindow: () => void;
  openSetup: () => void;
  quit: () => void;
}

export function createAppTray(assetsDir: string, callbacks: TrayCallbacks): Tray | null {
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
    tray.setToolTip('Personal Agent');
    const contextMenu = Menu.buildFromTemplate([
      { label: '显示 / 隐藏窗口', click: callbacks.toggleWindow },
      { label: '切换服务器…', click: callbacks.openSetup },
      { type: 'separator' },
      { label: '退出 Personal Agent', click: callbacks.quit },
    ]);
    tray.setContextMenu(contextMenu);
    if (!isMac) {
      tray.on('click', callbacks.toggleWindow);
    }
    return tray;
  } catch {
    // Some minimal Linux desktop environments lack system tray support.
    return null;
  }
}
