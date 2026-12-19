import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  type IpcMainInvokeEvent,
  type Tray,
} from 'electron';
import {
  APP_ORIGIN,
  APP_SCHEME,
  clampWindowBounds,
  effectiveAllowInsecureTls,
  isAppOrigin,
  isAppUrl,
  loadConfig,
  normalizeServerOrigin,
  sanitizeExternalUrl,
  saveConfig,
  SETUP_PATH,
  type DesktopConfig,
} from './config';
import { buildAppMenu } from './menu';
import { ApiProxy, probeServer, type ProxyTarget } from './proxy';
import { SessionStore, type SecretVault } from './session';
import { serveStaticAsset } from './static';
import { createAppTray } from './tray';

const GLOBAL_TOGGLE_SHORTCUT = 'CommandOrControl+Shift+Space';

// Register privileged secure custom scheme before app is ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

if (process.platform === 'win32') {
  app.setAppUserModelId('com.personalagent.desktop');
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

const appRoot = resolve(__dirname, '..');
const assetsDir = join(appRoot, 'assets');
const setupDir = join(__dirname, 'setup');
const webDistDir = join(appRoot, 'web-dist');

let configPath = '';
let config: DesktopConfig = {};
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let isQuitting = false;
let boundsSaveTimer: ReturnType<typeof setTimeout> | undefined;

const vault: SecretVault = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: (plain: string) => safeStorage.encryptString(plain).toString('base64'),
  decrypt: (cipher: string) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
};

const sessionStore = new SessionStore(vault, (persisted) => {
  config.encryptedRefreshToken = persisted.encryptedRefreshToken;
  config.refreshExpiresAt = persisted.refreshExpiresAt;
  persistConfig();
});

function currentTarget(): ProxyTarget | null {
  if (!config.serverOrigin) return null;
  return {
    origin: config.serverOrigin,
    allowInsecureLoopbackTls: effectiveAllowInsecureTls(config.serverOrigin, config.allowInsecureLoopbackTls),
  };
}

const apiProxy = new ApiProxy(currentTarget, sessionStore);

function persistConfig(): void {
  if (!configPath) return;
  try {
    saveConfig(configPath, config);
  } catch (error) {
    console.error('Failed to persist desktop config:', error instanceof Error ? error.message : String(error));
  }
}

function scheduleSaveWindowBounds(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(() => {
    captureWindowBounds();
    persistConfig();
  }, 250);
}

function captureWindowBounds(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const maximized = mainWindow.isMaximized();
  const bounds = maximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  config.windowBounds = {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    maximized,
  };
}

function isSetupSender(event: IpcMainInvokeEvent): boolean {
  try {
    const senderUrl = new URL(event.senderFrame?.url ?? '');
    return isAppUrl(senderUrl) && senderUrl.pathname === SETUP_PATH;
  } catch {
    return false;
  }
}

function missingBuildResponse(): Response {
  const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Personal Agent</title></head>
<body style="font-family:system-ui,sans-serif;padding:48px;max-width:560px;margin:auto;line-height:1.6">
  <h1>尚未找到用户端构建产物</h1>
  <p>请先在 <code>desktop/</code> 目录执行 <code>npm run build</code> 构建用户端与桌面端主进程，然后重新启动。</p>
</body>
</html>`;
  return new Response(html, {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function registerAppProtocol(): void {
  session.defaultSession.protocol.handle(APP_SCHEME, async (request) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    if (!isAppUrl(url)) {
      return new Response('Forbidden', { status: 403 });
    }

    if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) {
      return apiProxy.handle(request);
    }

    if (url.pathname === SETUP_PATH) {
      const result = serveStaticAsset(setupDir, '/setup.html', false);
      return new Response(new Uint8Array(result.body), {
        status: result.status,
        headers: { 'content-type': result.contentType, 'cache-control': result.cacheControl },
      });
    }

    if (url.pathname.startsWith('/__desktop/')) {
      const subPath = url.pathname.slice('/__desktop'.length);
      const result = serveStaticAsset(setupDir, subPath, false);
      return new Response(new Uint8Array(result.body), {
        status: result.status,
        headers: { 'content-type': result.contentType, 'cache-control': result.cacheControl },
      });
    }

    if (!existsSync(join(webDistDir, 'index.html'))) {
      return missingBuildResponse();
    }

    const result = serveStaticAsset(webDistDir, url.pathname, true);
    return new Response(new Uint8Array(result.body), {
      status: result.status,
      headers: { 'content-type': result.contentType, 'cache-control': result.cacheControl },
    });
  });
}

function configurePermissionsAndDownloads(): void {
  const allowedPermissions = new Set(['media', 'clipboard-sanitized-write', 'notifications']);
  const ses = session.defaultSession;

  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    if (!allowedPermissions.has(permission)) return false;
    if (requestingOrigin) return isAppOrigin(requestingOrigin);
    try {
      return isAppUrl(new URL(webContents?.getURL() ?? ''));
    } catch {
      return false;
    }
  });

  ses.setPermissionRequestHandler((webContents, permission, callback) => {
    try {
      const url = new URL(webContents.getURL());
      if (isAppUrl(url) && allowedPermissions.has(permission)) {
        callback(true);
        return;
      }
    } catch {
      // Fall through to deny.
    }
    callback(false);
  });

  ses.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ title: '保存文件' });
  });
}

function openExternalServerPath(pathname: string): void {
  if (!config.serverOrigin) return;
  const safe = sanitizeExternalUrl(new URL(pathname, config.serverOrigin).href);
  if (safe) {
    void shell.openExternal(safe);
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    showMainWindow();
  }
}

function loadAppEntry(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const target = config.serverOrigin ? `${APP_ORIGIN}/` : `${APP_ORIGIN}${SETUP_PATH}`;
  void mainWindow.loadURL(target);
}

function openSetupPage(): void {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    void mainWindow.loadURL(`${APP_ORIGIN}${SETUP_PATH}`);
  }
}

function refreshMenu(): void {
  const menu = buildAppMenu({
    openSetup: openSetupPage,
    openExternalAdmin: () => openExternalServerPath('/admin/'),
    hasServer: () => Boolean(config.serverOrigin),
    toggleWindow: toggleMainWindow,
    reload: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.reload();
      }
    },
    quit: () => {
      isQuitting = true;
      app.quit();
    },
  });
  Menu.setApplicationMenu(menu);
}

function createMainWindow(): void {
  const workAreas = screen.getAllDisplays().map((d) => d.workArea);
  const bounds = clampWindowBounds(config.windowBounds, workAreas);
  const iconPath = join(assetsDir, 'icon.png');

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 760,
    minHeight: 560,
    title: 'Personal Agent',
    icon: existsSync(iconPath) ? iconPath : undefined,
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  if (bounds.maximized) {
    mainWindow.maximize();
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('resize', scheduleSaveWindowBounds);
  mainWindow.on('move', scheduleSaveWindowBounds);
  mainWindow.on('close', (event) => {
    captureWindowBounds();
    persistConfig();
    if (!isQuitting && tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (isAppUrl(parsed) && parsed.pathname === '/download') {
        openExternalServerPath('/download');
        return { action: 'deny' };
      }
    } catch {
      return { action: 'deny' };
    }
    const safe = sanitizeExternalUrl(url);
    if (safe) {
      void shell.openExternal(safe);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const parsed = new URL(targetUrl);
      if (isAppUrl(parsed)) {
        if (parsed.pathname === '/download') {
          event.preventDefault();
          openExternalServerPath('/download');
        }
        return;
      }
      event.preventDefault();
      const safe = sanitizeExternalUrl(targetUrl);
      if (safe) {
        void shell.openExternal(safe);
      }
    } catch {
      event.preventDefault();
    }
  });

  loadAppEntry();
}

function registerSetupIpc(): void {
  ipcMain.handle('desktop:get-setup-state', (event) => {
    if (!isSetupSender(event)) throw new Error('FORBIDDEN');
    return {
      serverOrigin: config.serverOrigin ?? '',
      allowInsecureLoopbackTls: effectiveAllowInsecureTls(
        config.serverOrigin ?? '',
        config.allowInsecureLoopbackTls,
      ),
      encryptionAvailable: sessionStore.isPersistenceAvailable(),
      hasExistingServer: Boolean(config.serverOrigin),
      platform: process.platform,
      version: app.getVersion(),
    };
  });

  ipcMain.handle('desktop:test-server', async (event, raw: unknown) => {
    if (!isSetupSender(event)) throw new Error('FORBIDDEN');
    if (!raw || typeof raw !== 'object') {
      return { ok: false, message: '参数无效。' };
    }
    const payload = raw as { serverOrigin?: unknown; allowInsecureLoopbackTls?: unknown };
    return probeServer(
      typeof payload.serverOrigin === 'string' ? payload.serverOrigin : '',
      payload.allowInsecureLoopbackTls === true,
    );
  });

  ipcMain.handle('desktop:save-server', async (event, raw: unknown) => {
    if (!isSetupSender(event)) throw new Error('FORBIDDEN');
    if (!raw || typeof raw !== 'object') {
      return { ok: false, message: '参数无效。' };
    }
    const payload = raw as { serverOrigin?: unknown; allowInsecureLoopbackTls?: unknown };
    const rawOrigin = typeof payload.serverOrigin === 'string' ? payload.serverOrigin : '';
    const allowInsecure = payload.allowInsecureLoopbackTls === true;

    let normalized;
    try {
      normalized = normalizeServerOrigin(rawOrigin);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '服务器地址无效。' };
    }

    const probe = await probeServer(normalized.origin, allowInsecure);
    if (!probe.ok) {
      return { ok: false, message: probe.message };
    }

    const serverChanged = config.serverOrigin !== normalized.origin;
    if (serverChanged && config.serverOrigin) {
      await apiProxy.remoteLogoutCurrent();
    }

    config.serverOrigin = normalized.origin;
    config.allowInsecureLoopbackTls = effectiveAllowInsecureTls(normalized.origin, allowInsecure);
    persistConfig();
    refreshMenu();

    if (serverChanged) {
      sessionStore.clear();
      await session.defaultSession.clearCache().catch(() => undefined);
      await session.defaultSession
        .clearStorageData({ origin: APP_ORIGIN, storages: ['cookies', 'cachestorage'] })
        .catch(() => undefined);
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.webContents.executeJavaScript('sessionStorage.clear()').catch(() => undefined);
      }
    }

    loadAppEntry();
    return { ok: true };
  });

  ipcMain.handle('desktop:cancel-setup', (event) => {
    if (!isSetupSender(event)) throw new Error('FORBIDDEN');
    if (config.serverOrigin) {
      loadAppEntry();
    }
  });
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.on('activate', () => {
    showMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    clearTimeout(boundsSaveTimer);
    captureWindowBounds();
    persistConfig();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !tray) {
      app.quit();
    }
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });

  void app.whenReady().then(() => {
    configPath = join(app.getPath('userData'), 'config.json');
    config = loadConfig(configPath);
    sessionStore.restore({
      encryptedRefreshToken: config.encryptedRefreshToken,
      refreshExpiresAt: config.refreshExpiresAt,
    });

    registerAppProtocol();
    configurePermissionsAndDownloads();
    registerSetupIpc();
    refreshMenu();

    tray = createAppTray(assetsDir, {
      toggleWindow: toggleMainWindow,
      openSetup: openSetupPage,
      quit: () => {
        isQuitting = true;
        app.quit();
      },
    });

    globalShortcut.register(GLOBAL_TOGGLE_SHORTCUT, toggleMainWindow);
    createMainWindow();
  });
}
