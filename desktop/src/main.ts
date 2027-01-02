import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  Notification,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import {
  parseChangelog,
  resolveInstalledReleaseCode,
  type AppChangelog,
} from './changelog';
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
  UPDATES_PATH,
  type DesktopConfig,
} from './config';
import { LOCAL_PATH, registerLocalIpc } from './local-ipc';
import { buildAppMenu } from './menu';
import { ApiProxy, probeServer, type ProxyTarget } from './proxy';
import { SessionStore, type SecretVault } from './session';
import { serveStaticAsset } from './static';
import { createAppTray, type TrayController } from './tray';
import {
  DesktopUpdater,
  isAllowedDownloadUrl,
  normalizeUpdateFeedUrl,
  type UpdateState,
} from './updater';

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
const updatesUiDir = join(__dirname, 'updates');
const webDistDir = join(appRoot, 'web-dist');

function loadDesktopVersion(): { versionName: string; versionCode: number } {
  try {
    const pkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')) as {
      version?: unknown;
      versionCode?: unknown;
    };
    const versionName = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : app.getVersion();
    const versionCode = typeof pkg.versionCode === 'number' && Number.isInteger(pkg.versionCode) && pkg.versionCode > 0
      ? pkg.versionCode
      : 1;
    return { versionName, versionCode };
  } catch {
    return { versionName: app.getVersion(), versionCode: 1 };
  }
}

function loadBundledChangelog(): AppChangelog {
  try {
    const raw = readFileSync(join(assetsDir, 'changelog.json'), 'utf8');
    return parseChangelog(raw);
  } catch {
    return { releases: [] };
  }
}

const desktopVersion = loadDesktopVersion();
const bundledChangelog = loadBundledChangelog();

let configPath = '';
let localIpc: ReturnType<typeof registerLocalIpc> | undefined;
let localShutdown: 'idle' | 'waiting' | 'done' = 'idle';
let config: DesktopConfig = {};
let mainWindow: BrowserWindow | null = null;
let updatesWindow: BrowserWindow | null = null;
let trayController: TrayController | null = null;
let updater: DesktopUpdater | null = null;
let isQuitting = false;
let boundsSaveTimer: ReturnType<typeof setTimeout> | undefined;
let startupCheckTimer: ReturnType<typeof setTimeout> | undefined;
let notifiedVersionCode = 0;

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

function isUpdatesSender(event: IpcMainInvokeEvent): boolean {
  try {
    const senderUrl = new URL(event.senderFrame?.url ?? '');
    return isAppUrl(senderUrl) && senderUrl.pathname === UPDATES_PATH;
  } catch {
    return false;
  }
}

function updateTrayLabelForState(state: UpdateState): void {
  if (!trayController) return;
  if (state.phase === 'available' && state.release) {
    trayController.setUpdateStatus(`有新版本 v${state.release.versionName}`);
  } else if (state.phase === 'downloading' && state.release) {
    const pct = state.totalBytes && state.totalBytes > 0
      ? `${Math.min(100, Math.floor((state.downloadedBytes / state.totalBytes) * 100))}%`
      : '';
    trayController.setUpdateStatus(pct ? `正在下载 ${pct}` : '正在下载更新');
  } else if (state.phase === 'ready_to_install' && state.release) {
    trayController.setUpdateStatus(`v${state.release.versionName} 已就绪`);
  } else {
    trayController.setUpdateStatus(null);
  }
}

function handleUpdaterStateChange(state: UpdateState): void {
  updateTrayLabelForState(state);
  if (updatesWindow && !updatesWindow.isDestroyed()) {
    updatesWindow.webContents.send('desktop:updates-state', state);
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

    if (url.pathname === UPDATES_PATH) {
      const result = serveStaticAsset(updatesUiDir, '/updates.html', false);
      return new Response(new Uint8Array(result.body), {
        status: result.status,
        headers: { 'content-type': result.contentType, 'cache-control': result.cacheControl },
      });
    }

    if (url.pathname.startsWith('/__desktop/')) {
      const subPath = url.pathname.slice('/__desktop'.length);
      const primary = serveStaticAsset(setupDir, subPath, false);
      const result = primary.status === 404 ? serveStaticAsset(updatesUiDir, subPath, false) : primary;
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
      headers: {
        'content-type': result.contentType,
        'cache-control': result.cacheControl,
        ...(url.pathname === LOCAL_PATH && {
          'content-security-policy': "default-src 'self'; connect-src app://personal-agent/assets/; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        }),
      },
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
  const target = config.localMode || !config.serverOrigin ? LOCAL_PATH : '/';
  void mainWindow.loadURL(APP_ORIGIN + target);
}

function openSetupPage(): void {
  showMainWindow();
  if (mainWindow && !mainWindow.isDestroyed()) {
    void mainWindow.loadURL(`${APP_ORIGIN}${SETUP_PATH}`);
  }
}

function openUpdatesWindow(tab: 'updates' | 'changelog'): void {
  if (updatesWindow && !updatesWindow.isDestroyed()) {
    if (updatesWindow.isMinimized()) updatesWindow.restore();
    updatesWindow.show();
    updatesWindow.focus();
    updatesWindow.webContents.send('desktop:updates-tab', tab);
    return;
  }
  const iconPath = join(assetsDir, 'icon.png');
  updatesWindow = new BrowserWindow({
    width: 600,
    height: 660,
    minWidth: 500,
    minHeight: 460,
    title: '版本与更新 — Personal Agent',
    icon: existsSync(iconPath) ? iconPath : undefined,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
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
  updatesWindow.setMenuBarVisibility(false);
  updatesWindow.once('ready-to-show', () => {
    updatesWindow?.show();
  });
  updatesWindow.on('closed', () => {
    updatesWindow = null;
  });
  updatesWindow.webContents.setWindowOpenHandler(({ url }) => {
    const safe = sanitizeExternalUrl(url);
    if (safe) void shell.openExternal(safe);
    return { action: 'deny' };
  });
  updatesWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const parsed = new URL(targetUrl);
      if (isAppUrl(parsed) && parsed.pathname === UPDATES_PATH) return;
      event.preventDefault();
      const safe = sanitizeExternalUrl(targetUrl);
      if (safe) void shell.openExternal(safe);
    } catch {
      event.preventDefault();
    }
  });
  void updatesWindow.loadURL(`${APP_ORIGIN}${UPDATES_PATH}?tab=${tab}`);
}

function refreshMenu(): void {
  const menu = buildAppMenu({
    openSetup: openSetupPage,
    openUpdates: openUpdatesWindow,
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
    if (!isQuitting && trayController) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.on('closed', () => {
    localIpc?.detachInteractiveBrowser();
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
        if (parsed.pathname === '/' && !config.serverOrigin) {
          event.preventDefault();
          openSetupPage();
          return;
        }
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

  mainWindow.webContents.on('did-navigate', (_event, targetUrl) => {
    const url = new URL(targetUrl);
    if (!isAppUrl(url) || (url.pathname !== LOCAL_PATH && url.pathname !== '/')) return;
    const localMode = url.pathname === LOCAL_PATH;
    if (!localMode) {
      localIpc?.detachInteractiveBrowser();
    }
    if (config.localMode === localMode) return;
    config.localMode = localMode;
    persistConfig();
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

    if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(APP_ORIGIN + '/');
    return { ok: true };
  });

  ipcMain.handle('desktop:cancel-setup', (event) => {
    if (!isSetupSender(event)) throw new Error('FORBIDDEN');
    if (config.serverOrigin) {
      loadAppEntry();
    }
  });
}

function runUpdateCheck(silent: boolean): void {
  if (!updater) return;
  const allowInsecure = Boolean(
    config.serverOrigin && effectiveAllowInsecureTls(config.serverOrigin, config.allowInsecureLoopbackTls),
  );
  void updater
    .checkForUpdates({
      serverOrigin: config.serverOrigin,
      customFeedUrl: config.updateFeedUrl,
      allowInsecureLoopbackTls: allowInsecure,
    })
    .then((state) => {
      if (!silent || !Notification.isSupported()) return;
      if ((state.phase === 'available' || state.phase === 'ready_to_install') && state.release) {
        if (state.release.versionCode <= notifiedVersionCode) return;
        notifiedVersionCode = state.release.versionCode;
        const notification = new Notification({
          title: `发现新版本 v${state.release.versionName}`,
          body: state.phase === 'ready_to_install'
            ? '安装包已校验就绪，点击查看并安装。'
            : '点击打开更新窗口查看发行说明并下载。',
        });
        notification.on('click', () => openUpdatesWindow('updates'));
        notification.show();
      }
    });
}

function registerUpdatesIpc(): void {
  ipcMain.handle('desktop:updates-init', (event) => {
    if (!isUpdatesSender(event)) throw new Error('FORBIDDEN');
    return {
      customFeedUrl: config.updateFeedUrl ?? '',
      changelog: bundledChangelog,
      installedReleaseCode: resolveInstalledReleaseCode(
        bundledChangelog.releases,
        desktopVersion.versionName,
        desktopVersion.versionCode,
      ),
      state: updater?.getState() ?? null,
    };
  });

  ipcMain.handle('desktop:updates-check', async (event) => {
    if (!isUpdatesSender(event)) throw new Error('FORBIDDEN');
    if (!updater) return null;
    const allowInsecure = Boolean(
      config.serverOrigin && effectiveAllowInsecureTls(config.serverOrigin, config.allowInsecureLoopbackTls),
    );
    return updater.checkForUpdates({
      serverOrigin: config.serverOrigin,
      customFeedUrl: config.updateFeedUrl,
      allowInsecureLoopbackTls: allowInsecure,
    });
  });

  ipcMain.handle('desktop:updates-save-feed', (event, raw: unknown) => {
    if (!isUpdatesSender(event)) throw new Error('FORBIDDEN');
    if (typeof raw !== 'string') {
      return { ok: false, message: '更新源参数无效。' };
    }
    try {
      const normalized = normalizeUpdateFeedUrl(raw);
      config.updateFeedUrl = normalized || undefined;
      persistConfig();
      return { ok: true, feedUrl: normalized };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '更新源地址无效。' };
    }
  });

  ipcMain.handle('desktop:updates-download', (event) => {
    if (!isUpdatesSender(event)) throw new Error('FORBIDDEN');
    void updater?.startDownload();
  });

  ipcMain.handle('desktop:updates-pause', (event) => {
    if (!isUpdatesSender(event)) throw new Error('FORBIDDEN');
    updater?.pauseDownload();
  });

  ipcMain.handle('desktop:updates-cancel', (event) => {
    if (!isUpdatesSender(event)) throw new Error('FORBIDDEN');
    updater?.cancelDownload();
  });

  ipcMain.handle('desktop:updates-install', async (event) => {
    if (!isUpdatesSender(event)) throw new Error('FORBIDDEN');
    const state = updater?.getState();
    if (!state || state.phase !== 'ready_to_install' || !state.filePath || !existsSync(state.filePath)) {
      return { ok: false, message: '安装包尚未就绪，请先下载完成。' };
    }
    const filePath = state.filePath;
    if (process.platform === 'linux' && filePath.toLowerCase().endsWith('.appimage')) {
      try {
        chmodSync(filePath, 0o755);
      } catch {
        // Reveal file anyway so the user can inspect permissions.
      }
      shell.showItemInFolder(filePath);
      return { ok: true };
    }
    if (process.platform === 'darwin' && filePath.toLowerCase().endsWith('.zip')) {
      shell.showItemInFolder(filePath);
      return { ok: true };
    }
    const openErr = await shell.openPath(filePath);
    if (openErr) {
      return { ok: false, message: `无法启动安装程序：${openErr}` };
    }
    if (process.platform === 'win32' && updatesWindow && !updatesWindow.isDestroyed()) {
      const choice = await dialog.showMessageBox(updatesWindow, {
        type: 'info',
        title: '安装程序已启动',
        message: '已打开新版安装向导。',
        detail: '如安装过程中提示文件被占用，建议退出当前 Personal Agent 以完成覆盖安装。',
        buttons: ['立即退出并安装', '稍后退出'],
        defaultId: 0,
        cancelId: 1,
      });
      if (choice.response === 0) {
        isQuitting = true;
        app.quit();
      }
    }
    return { ok: true };
  });

  ipcMain.handle('desktop:updates-open-browser', (event) => {
    if (!isUpdatesSender(event)) throw new Error('FORBIDDEN');
    const url = updater?.getState().release?.downloadUrl;
    if (url && isAllowedDownloadUrl(url)) {
      const safe = sanitizeExternalUrl(url);
      if (safe) void shell.openExternal(safe);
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

  app.on('before-quit', (event) => {
    isQuitting = true;
    if (localShutdown === 'waiting') {
      event.preventDefault();
      return;
    }
    if (localShutdown === 'idle') {
      const cleanup = localIpc?.shutdown();
      if (cleanup) {
        event.preventDefault();
        localShutdown = 'waiting';
        void cleanup.finally(() => {
          localShutdown = 'done';
          setImmediate(() => app.quit());
        });
        return;
      }
      localShutdown = 'done';
    }
    clearTimeout(boundsSaveTimer);
    clearTimeout(startupCheckTimer);
    captureWindowBounds();
    persistConfig();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !trayController) {
      app.quit();
    }
  });

  app.on('will-quit', () => {
    localIpc?.close();
    globalShortcut.unregisterAll();
  });

  void app.whenReady().then(() => {
    configPath = join(app.getPath('userData'), 'config.json');
    config = loadConfig(configPath);
    sessionStore.restore({
      encryptedRefreshToken: config.encryptedRefreshToken,
      refreshExpiresAt: config.refreshExpiresAt,
    });
    updater = new DesktopUpdater(
      join(app.getPath('userData'), 'updates'),
      desktopVersion.versionName,
      desktopVersion.versionCode,
      handleUpdaterStateChange,
    );

    registerAppProtocol();
    configurePermissionsAndDownloads();
    registerSetupIpc();
    localIpc = registerLocalIpc(join(app.getPath('userData'), 'local', 'workspace.sqlite'), () => mainWindow,
      () => currentTarget()?.origin, (request, origin) => apiProxy.handle(request, origin));
    registerUpdatesIpc();
    refreshMenu();

    trayController = createAppTray(assetsDir, {
      toggleWindow: toggleMainWindow,
      openSetup: openSetupPage,
      openUpdates: openUpdatesWindow,
      quit: () => {
        isQuitting = true;
        app.quit();
      },
    });

    globalShortcut.register(GLOBAL_TOGGLE_SHORTCUT, toggleMainWindow);
    createMainWindow();

    if (config.serverOrigin || config.updateFeedUrl) {
      startupCheckTimer = setTimeout(() => runUpdateCheck(true), 5_000);
    }
  });
}
