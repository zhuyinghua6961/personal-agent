import { BrowserWindow, WebContentsView, session, shell } from 'electron';
import type {
  BrowserAddressZone,
  BrowserConsoleEntry,
  BrowserPendingTakeover,
  LocalBrowserCapturedContext,
  LocalInteractiveBrowserAction,
  LocalInteractiveBrowserBounds,
  LocalInteractiveBrowserState,
} from '../../frontend/user/src/desktopLocal/contract';
import { sanitizeExternalUrl } from './config';
import {
  boundBrowserResult,
  captureViewportJpeg,
  extractPageContent,
  hasVisiblePasswordInput,
  type LocalBrowserReadOutcome,
} from './local-browser';
import { browserURL } from './local-browser-egress';
import {
  classifyInteractiveUrl,
  normalizeInteractiveAddress,
  shouldBlockInteractiveRequest,
} from './local-browser-policy';
import { LocalExecutionError } from './local-execution';
import { redact } from './local-history';
import { LocalInputError } from './local-workspace';

export const INTERACTIVE_BROWSER_PARTITION = 'persist:local-browser-interactive';
const MIN_STAGE_WIDTH = 200;
const MIN_STAGE_HEIGHT = 140;
const MAX_CONSOLE_ENTRIES = 30;
const MAX_CONSOLE_MESSAGE_LENGTH = 400;
const MAX_CONTEXT_TEXT_BYTES = 32 * 1024;

type LayoutState = {
  visible: boolean;
  occluded: boolean;
  bounds?: LocalInteractiveBrowserBounds;
};

type ActiveTakeover = {
  req: BrowserPendingTakeover;
  resolve: (outcome: LocalBrowserReadOutcome) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
  submitting: boolean;
};

export interface BrowserTakeoverHandler {
  requestTakeover(
    req: BrowserPendingTakeover,
    signal: AbortSignal,
    isDeadlineExpired: () => boolean,
  ): Promise<LocalBrowserReadOutcome>;
}

function clipUtf8String(text: string, maxBytes: number): { text: string; clipped: boolean } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= maxBytes) return { text, clipped: false };
  return {
    text: new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true }),
    clipped: true,
  };
}

export class LocalBrowserController implements BrowserTakeoverHandler {
  private view: WebContentsView | null = null;
  private popoutWindow: BrowserWindow | null = null;
  private readonly authPopups = new Set<BrowserWindow>();
  private attachedTo: 'none' | 'main' | 'popout' = 'none';
  private layout: LayoutState = { visible: false, occluded: false };
  private readonly allowedPrivate = new Set<string>();
  private sessionConfigured = false;
  private consoleSeq = 0;
  private stillFrameTimer: ReturnType<typeof setTimeout> | undefined;
  private captureInFlight = false;
  private activeTakeover: ActiveTakeover | null = null;
  private disposed = false;

  private state: LocalInteractiveBrowserState = {
    status: 'idle',
    mode: 'sidebar',
    url: '',
    title: '',
    canGoBack: false,
    canGoForward: false,
    loading: false,
    allowedPrivateOrigins: [],
    consoleErrors: [],
  };

  constructor(
    private readonly getMainWindow: () => BrowserWindow | null,
    private readonly emitState: (state: LocalInteractiveBrowserState) => void,
  ) {}

  getState(): LocalInteractiveBrowserState {
    return this.snapshot();
  }

  async navigate(rawUrl: string): Promise<LocalInteractiveBrowserState> {
    if (typeof rawUrl !== 'string') throw new LocalInputError('网址参数无效。');
    const classified = normalizeInteractiveAddress(rawUrl);
    if (!classified.ok) throw new LocalInputError(classified.reason);

    if (classified.zone === 'private' && !this.allowedPrivate.has(classified.origin)) {
      this.state = {
        ...this.state,
        error: undefined,
        pendingPrivateApproval: { origin: classified.origin, url: classified.url.href },
      };
      this.broadcast();
      return this.snapshot();
    }

    const view = this.ensureView();
    this.state = {
      ...this.state,
      status: 'loading',
      url: classified.url.href,
      zone: classified.zone,
      loading: true,
      error: undefined,
      pendingPrivateApproval: undefined,
      consoleErrors: [],
    };
    this.applyLayout();
    this.broadcast();
    if (this.state.mode === 'popout' && this.popoutWindow && !this.popoutWindow.isDestroyed()) {
      this.popoutWindow.show();
      this.popoutWindow.focus();
    }
    void view.webContents.loadURL(classified.url.href).catch(() => {
      // Load failures are surfaced via did-fail-load.
    });
    return this.snapshot();
  }

  async approvePrivate(origin: string, allow: boolean): Promise<LocalInteractiveBrowserState> {
    if (typeof origin !== 'string' || !origin.trim()) throw new LocalInputError('内网源参数无效。');
    const pending = this.state.pendingPrivateApproval;
    if (!allow) {
      if (pending?.origin === origin) {
        this.state = { ...this.state, pendingPrivateApproval: undefined };
        this.broadcast();
      }
      return this.snapshot();
    }

    const classified = classifyInteractiveUrl(origin);
    if (!classified.ok || classified.zone !== 'private') {
      throw new LocalInputError('仅可对有效的内网地址授予访问权限。');
    }

    this.allowedPrivate.add(classified.origin);
    const nextUrl = pending?.origin === classified.origin ? pending.url : undefined;
    this.state = {
      ...this.state,
      allowedPrivateOrigins: [...this.allowedPrivate],
      pendingPrivateApproval: pending?.origin === classified.origin ? undefined : pending,
    };
    this.broadcast();

    if (nextUrl) {
      return this.navigate(nextUrl);
    }
    return this.snapshot();
  }

  async control(action: LocalInteractiveBrowserAction): Promise<LocalInteractiveBrowserState> {
    switch (action) {
      case 'back':
        if (this.view && !this.view.webContents.isDestroyed() && this.view.webContents.navigationHistory.canGoBack()) {
          this.view.webContents.navigationHistory.goBack();
        }
        return this.snapshot();
      case 'forward':
        if (this.view && !this.view.webContents.isDestroyed() && this.view.webContents.navigationHistory.canGoForward()) {
          this.view.webContents.navigationHistory.goForward();
        }
        return this.snapshot();
      case 'reload':
        if (this.view && !this.view.webContents.isDestroyed()) {
          this.state = { ...this.state, error: undefined, loading: true, status: 'loading' };
          this.broadcast();
          if (this.view.webContents.getURL()) {
            this.view.webContents.reload();
          } else if (this.state.url) {
            void this.view.webContents.loadURL(this.state.url).catch(() => {});
          }
        } else if (this.state.url) {
          return this.navigate(this.state.url);
        }
        return this.snapshot();
      case 'stop':
        if (this.view && !this.view.webContents.isDestroyed()) {
          this.view.webContents.stop();
          this.state = {
            ...this.state,
            loading: false,
            status: this.state.error ? 'error' : this.state.url ? 'ready' : 'idle',
          };
          this.broadcast();
        }
        return this.snapshot();
      case 'popout':
        this.openPopout();
        return this.snapshot();
      case 'dock':
        this.dockToSidebar();
        return this.snapshot();
      case 'clear-console':
        this.state = { ...this.state, consoleErrors: [] };
        this.broadcast();
        return this.snapshot();
      case 'open-external': {
        const safe = sanitizeExternalUrl(this.state.url);
        if (!safe) throw new LocalInputError('当前没有可在系统浏览器打开的网址。');
        void shell.openExternal(safe);
        return this.snapshot();
      }
      case 'clear-site':
        await this.clearCurrentSiteData();
        return this.snapshot();
      case 'clear-all':
        await this.clearAllData();
        return this.snapshot();
      default:
        throw new LocalInputError('不支持的浏览器操作。');
    }
  }

  syncLayout(input: LayoutState): void {
    const bounds = input.bounds &&
      Number.isFinite(input.bounds.x) && Number.isFinite(input.bounds.y) &&
      Number.isFinite(input.bounds.width) && Number.isFinite(input.bounds.height)
      ? {
        x: Math.max(0, Math.round(input.bounds.x)),
        y: Math.max(0, Math.round(input.bounds.y)),
        width: Math.max(0, Math.round(input.bounds.width)),
        height: Math.max(0, Math.round(input.bounds.height)),
      } : undefined;

    this.layout = {
      visible: Boolean(input.visible),
      occluded: Boolean(input.occluded),
      bounds,
    };
    this.applyLayout();
  }

  detachFromMainWindow(): void {
    this.layout = { visible: false, occluded: false };
    this.detachViewFromMain();
  }

  requestTakeover(
    req: BrowserPendingTakeover,
    signal: AbortSignal,
    isDeadlineExpired: () => boolean,
  ): Promise<LocalBrowserReadOutcome> {
    if (this.disposed) {
      return Promise.reject(new LocalExecutionError('BROWSER_PAGE_UNAVAILABLE', '内置浏览器已关闭。'));
    }
    if (signal.aborted) {
      return Promise.reject(new LocalExecutionError('BROWSER_TIMEOUT', '等待接管已取消或超时。'));
    }
    if (this.activeTakeover) {
      return Promise.reject(new LocalExecutionError('BROWSER_BUSY', '侧栏浏览器正在等待另一个页面登录接管。'));
    }

    return new Promise<LocalBrowserReadOutcome>((resolve, reject) => {
      const onAbort = () => {
        if (!this.activeTakeover || this.activeTakeover.req.callId !== req.callId) return;
        const current = this.activeTakeover;
        this.activeTakeover = null;
        const expired = isDeadlineExpired();
        this.state = {
          ...this.state,
          pendingTakeover: undefined,
          ...(expired && {
            expiredTakeover: {
              sessionId: req.sessionId,
              turnId: req.turnId,
              url: this.state.url || req.url,
              expiredAt: new Date().toISOString(),
            },
          }),
        };
        this.broadcast();
        current.reject(new LocalExecutionError(
          expired ? 'BROWSER_TIMEOUT' : 'BROWSER_LOGIN_REQUIRED',
          expired ? '本轮登录接管已超时。' : '已停止登录接管。',
        ));
      };

      this.activeTakeover = { req, resolve, reject, signal, onAbort, submitting: false };
      signal.addEventListener('abort', onAbort, { once: true });

      this.state = {
        ...this.state,
        pendingTakeover: { ...req },
        expiredTakeover: undefined,
      };
      this.broadcast();

      void this.navigate(req.url).catch(() => {
        // Keep takeover open so the user can inspect or skip even if initial load errors.
      });
    });
  }

  async resolveTakeover(callId: string, action: 'submit' | 'skip'): Promise<LocalInteractiveBrowserState> {
    const active = this.activeTakeover;
    if (!active || active.req.callId !== callId) {
      throw new LocalInputError('该登录接管请求已结束或失效。');
    }
    if (active.submitting) {
      throw new LocalInputError('正在提取当前页面内容，请稍候。');
    }
    if (action === 'skip') {
      this.activeTakeover = null;
      active.signal.removeEventListener('abort', active.onAbort);
      this.state = { ...this.state, pendingTakeover: undefined };
      this.broadcast();
      active.reject(new LocalExecutionError('BROWSER_LOGIN_REQUIRED', '已跳过该网页的登录接管。'));
      return this.snapshot();
    }

    if (!this.view || this.view.webContents.isDestroyed()) {
      throw new LocalInputError('当前没有可读取的浏览器页面。');
    }
    const contents = this.view.webContents;
    active.submitting = true;
    try {
      if (await hasVisiblePasswordInput(contents)) {
        throw new LocalInputError('当前页面仍包含密码输入框，请完成登录并进入目标内容页后再交给助手。');
      }
      const currentUrl = contents.getURL() || this.state.url;
      const final = browserURL(currentUrl);
      if (!final) {
        throw new LocalInputError('当前页面不是可回传的公开 HTTPS 网页，请返回目标网页后再提交。');
      }
      const page = await extractPageContent(contents);
      if (page.login) {
        throw new LocalInputError('检测到页面仍在登录界面，请完成登录后再交给助手。');
      }
      if (!page.text.trim()) {
        throw new LocalInputError('页面正文尚未加载完成，请稍候片刻后再试。');
      }
      const result = boundBrowserResult(
        final.origin + final.pathname,
        page.title || contents.getTitle() || final.hostname,
        page.text,
        page.clipped,
      );
      const screenshot = await captureViewportJpeg(contents, { maxWidth: 1280, quality: 76 });
      if (this.activeTakeover !== active) {
        throw new LocalInputError('该登录接管请求已超时或取消。');
      }
      this.activeTakeover = null;
      active.signal.removeEventListener('abort', active.onAbort);
      this.state = { ...this.state, pendingTakeover: undefined, expiredTakeover: undefined };
      this.broadcast();
      active.resolve({ result, screenshot });
      return this.snapshot();
    } finally {
      active.submitting = false;
    }
  }

  dismissExpiredTakeover(): LocalInteractiveBrowserState {
    if (this.state.expiredTakeover) {
      this.state = { ...this.state, expiredTakeover: undefined };
      this.broadcast();
    }
    return this.snapshot();
  }

  async captureContext(includeScreenshot: boolean): Promise<LocalBrowserCapturedContext> {
    if (this.disposed || !this.view || this.view.webContents.isDestroyed() || this.state.status === 'idle' || !this.state.url) {
      throw new LocalInputError('侧栏浏览器尚未打开任何网页。');
    }
    const contents = this.view.webContents;
    if (await hasVisiblePasswordInput(contents)) {
      throw new LocalInputError('当前页面包含密码输入框，为保护隐私已禁止提取内容或截图。');
    }
    const currentUrl = contents.getURL() || this.state.url;
    const classified = classifyInteractiveUrl(currentUrl);
    if (!classified.ok) {
      throw new LocalInputError(classified.reason);
    }

    let rawText = '';
    let rawTitle = contents.getTitle().trim() || this.state.title;
    let rawClipped = false;
    try {
      const extracted = await extractPageContent(contents);
      if (extracted.login) {
        throw new LocalInputError('当前页面处于登录界面，为保护隐私已禁止提取内容或截图。');
      }
      rawText = extracted.text;
      if (extracted.title) rawTitle = extracted.title;
      rawClipped = extracted.clipped;
    } catch (error) {
      if (error instanceof LocalInputError) throw error;
      // Error / blank pages may fail script extraction; still allow URL + console errors + screenshot.
    }

    const cleanTitle = Array.from(redact(rawTitle).replaceAll('\0', '').trim()).slice(0, 512).join('') || classified.url.hostname;
    const cleanText = clipUtf8String(redact(rawText).replaceAll('\0', '').trim(), MAX_CONTEXT_TEXT_BYTES);
    const consoleErrors = this.state.consoleErrors.slice(-MAX_CONSOLE_ENTRIES).map((entry) => ({
      level: entry.level,
      message: Array.from(redact(entry.message)).slice(0, 500).join(''),
      ...(entry.source && { source: Array.from(redact(entry.source)).slice(0, 200).join('') }),
      ...(entry.line && entry.line > 0 && { line: entry.line }),
    }));

    let screenshot: LocalBrowserCapturedContext['screenshot'];
    if (includeScreenshot) {
      const jpeg = await captureViewportJpeg(contents, { maxWidth: 1440, quality: 80, maxBytes: 1_500_000 });
      if (!jpeg) {
        throw new LocalInputError('无法捕获当前页面截图，请确认页面已显示且不包含密码输入框。');
      }
      const thumb = await captureViewportJpeg(contents, { maxWidth: 200, quality: 65, maxBytes: 64_000 });
      screenshot = {
        mime: 'image/jpeg',
        bytes: new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength),
        thumbnailDataUrl: 'data:image/jpeg;base64,' + (thumb ?? jpeg).toString('base64'),
      };
    }

    return {
      page: {
        url: classified.url.href,
        title: cleanTitle,
        zone: classified.zone,
        text: cleanText.text,
        clipped: rawClipped || cleanText.clipped,
        capturedAt: new Date().toISOString(),
        consoleErrors,
      },
      ...(screenshot && { screenshot }),
    };
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.stillFrameTimer);
    this.stillFrameTimer = undefined;
    this.cancelActiveTakeover('内置浏览器已关闭。');

    for (const popup of [...this.authPopups]) {
      if (!popup.isDestroyed()) popup.destroy();
    }
    this.authPopups.clear();

    this.detachViewFromPopout();
    this.detachViewFromMain();

    if (this.popoutWindow && !this.popoutWindow.isDestroyed()) {
      this.popoutWindow.destroy();
    }
    this.popoutWindow = null;

    if (this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents.close();
    }
    this.view = null;
    this.attachedTo = 'none';
  }

  private snapshot(): LocalInteractiveBrowserState {
    return {
      ...this.state,
      allowedPrivateOrigins: [...this.state.allowedPrivateOrigins],
      consoleErrors: this.state.consoleErrors.map((entry) => ({ ...entry })),
      ...(this.state.pendingPrivateApproval && {
        pendingPrivateApproval: { ...this.state.pendingPrivateApproval },
      }),
      ...(this.state.pendingTakeover && {
        pendingTakeover: { ...this.state.pendingTakeover },
      }),
      ...(this.state.expiredTakeover && {
        expiredTakeover: { ...this.state.expiredTakeover },
      }),
    };
  }

  private cancelActiveTakeover(message: string): void {
    const active = this.activeTakeover;
    if (!active) return;
    this.activeTakeover = null;
    active.signal.removeEventListener('abort', active.onAbort);
    active.reject(new LocalExecutionError('BROWSER_LOGIN_REQUIRED', message));
  }

  private broadcast(): void {
    if (this.disposed) return;
    this.emitState(this.snapshot());
  }

  private ensureSession() {
    const ses = session.fromPartition(INTERACTIVE_BROWSER_PARTITION, { cache: true });
    if (this.sessionConfigured) return ses;
    this.sessionConfigured = true;

    ses.setPermissionCheckHandler(() => false);
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.on('will-download', (event) => event.preventDefault());

    ses.webRequest.onBeforeRequest((details, callback) => {
      const resourceType = details.resourceType;
      if (resourceType === 'mainFrame') {
        const classified = classifyInteractiveUrl(details.url);
        if (!classified.ok) {
          callback({ cancel: true });
          return;
        }
        const currentMainZone = this.zoneForWebContentsId(details.webContentsId);
        if (currentMainZone === 'public' && classified.zone !== 'public') {
          callback({ cancel: true });
          return;
        }
        if (classified.zone === 'private' && !this.allowedPrivate.has(classified.origin)) {
          if (this.view && !this.view.webContents.isDestroyed() && details.webContentsId === this.view.webContents.id) {
            this.state = {
              ...this.state,
              loading: false,
              pendingPrivateApproval: { origin: classified.origin, url: classified.url.href },
            };
            this.broadcast();
          }
          callback({ cancel: true });
          return;
        }
        callback({});
        return;
      }

      const mainZone = this.zoneForWebContentsId(details.webContentsId);
      const blocked = shouldBlockInteractiveRequest(mainZone, details.url, this.allowedPrivate, resourceType);
      callback(blocked ? { cancel: true } : {});
    });

    return ses;
  }

  private zoneForWebContentsId(webContentsId?: number): BrowserAddressZone | undefined {
    if (webContentsId !== undefined && this.view && !this.view.webContents.isDestroyed() && this.view.webContents.id === webContentsId) {
      return this.state.zone;
    }
    for (const popup of this.authPopups) {
      if (!popup.isDestroyed() && popup.webContents.id === webContentsId) {
        const classified = classifyInteractiveUrl(popup.webContents.getURL());
        return classified.ok ? classified.zone : 'public';
      }
    }
    return this.state.zone;
  }

  private ensureView(): WebContentsView {
    if (this.view && !this.view.webContents.isDestroyed()) return this.view;

    const ses = this.ensureSession();
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: true,
      },
    });
    view.setBackgroundColor('#ffffff');
    this.view = view;
    const contents = view.webContents;

    contents.on('did-start-loading', () => {
      if (this.view !== view) return;
      this.state = {
        ...this.state,
        status: 'loading',
        loading: true,
        error: undefined,
      };
      this.broadcast();
    });

    contents.on('did-stop-loading', () => {
      if (this.view !== view || contents.isDestroyed()) return;
      this.syncNavigationMetadata(contents, false);
      this.scheduleStillFrame(180);
    });

    contents.on('did-navigate', (_event, targetUrl) => {
      if (this.view !== view || contents.isDestroyed()) return;
      this.syncNavigationMetadata(contents, contents.isLoading(), targetUrl);
      this.scheduleStillFrame(260);
    });

    contents.on('did-navigate-in-page', (_event, targetUrl, isMainFrame) => {
      if (!isMainFrame || this.view !== view || contents.isDestroyed()) return;
      this.syncNavigationMetadata(contents, contents.isLoading(), targetUrl);
      this.scheduleStillFrame(260);
    });

    contents.on('page-title-updated', (_event, title) => {
      if (this.view !== view) return;
      const cleanTitle = title.trim();
      this.state = { ...this.state, title: cleanTitle };
      if (this.popoutWindow && !this.popoutWindow.isDestroyed()) {
        this.popoutWindow.setTitle(cleanTitle ? `${cleanTitle} — 内置浏览器` : '内置浏览器 — Personal Agent');
      }
      this.broadcast();
    });

    contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || this.view !== view) return;
      const detail = errorDescription ? `${errorDescription} (${errorCode})` : String(errorCode);
      this.state = {
        ...this.state,
        status: 'error',
        loading: false,
        url: validatedURL || this.state.url,
        error: `无法加载网页：${detail}`,
        canGoBack: contents.navigationHistory.canGoBack(),
        canGoForward: contents.navigationHistory.canGoForward(),
      };
      this.broadcast();
    });

    contents.on('will-navigate', (event, targetUrl) => {
      this.guardNavigation(event, targetUrl, true);
    });

    contents.on('will-redirect', (event, targetUrl) => {
      this.guardNavigation(event, targetUrl, true);
    });

    contents.setWindowOpenHandler(({ url }) => {
      const classified = classifyInteractiveUrl(url);
      if (!classified.ok) return { action: 'deny' };
      if (this.state.zone === 'public' && classified.zone !== 'public') {
        return { action: 'deny' };
      }
      if (classified.zone === 'private' && !this.allowedPrivate.has(classified.origin)) {
        this.state = {
          ...this.state,
          pendingPrivateApproval: { origin: classified.origin, url: classified.url.href },
        };
        this.broadcast();
        return { action: 'deny' };
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 540,
          height: 680,
          minWidth: 420,
          minHeight: 480,
          autoHideMenuBar: true,
          webPreferences: {
            session: ses,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
          },
        },
      };
    });

    contents.on('did-create-window', (childWin) => {
      this.authPopups.add(childWin);
      childWin.on('closed', () => {
        this.authPopups.delete(childWin);
      });
      childWin.webContents.on('will-navigate', (event, targetUrl) => {
        this.guardNavigation(event, targetUrl, false);
      });
      childWin.webContents.on('will-redirect', (event, targetUrl) => {
        this.guardNavigation(event, targetUrl, false);
      });
    });

    contents.on('console-message', (details) => {
      if (this.view !== view) return;
      const level = details.level === 'error' ? 'error' : details.level === 'warning' ? 'warning' : null;
      if (!level) return;
      const rawMessage = typeof details.message === 'string' ? details.message.trim() : '';
      if (!rawMessage) return;
      const message = Array.from(redact(rawMessage)).slice(0, MAX_CONSOLE_MESSAGE_LENGTH).join('');
      const source = details.sourceId ? redact(details.sourceId).slice(0, 200) : undefined;
      const entry: BrowserConsoleEntry = {
        id: ++this.consoleSeq,
        level,
        message,
        source,
        line: details.lineNumber > 0 ? details.lineNumber : undefined,
        at: new Date().toISOString(),
      };
      const next = [...this.state.consoleErrors, entry].slice(-MAX_CONSOLE_ENTRIES);
      this.state = { ...this.state, consoleErrors: next };
      this.broadcast();
    });

    contents.on('render-process-gone', () => {
      if (this.view !== view) return;
      this.detachViewFromPopout();
      this.detachViewFromMain();
      this.view = null;
      this.state = {
        ...this.state,
        status: 'error',
        loading: false,
        error: '网页渲染进程意外中断，请点击刷新重新打开。',
      };
      this.broadcast();
    });

    return view;
  }

  private guardNavigation(event: Electron.Event, targetUrl: string, primaryView: boolean): void {
    const classified = classifyInteractiveUrl(targetUrl);
    if (!classified.ok) {
      event.preventDefault();
      if (primaryView) {
        this.state = { ...this.state, loading: false, error: classified.reason };
        this.broadcast();
      }
      return;
    }
    if (this.state.zone === 'public' && classified.zone !== 'public') {
      event.preventDefault();
      if (primaryView) {
        this.state = {
          ...this.state,
          loading: false,
          error: '已阻止公网页面跳转到本机或内网地址。',
        };
        this.broadcast();
      }
      return;
    }
    if (classified.zone === 'private' && !this.allowedPrivate.has(classified.origin)) {
      event.preventDefault();
      if (primaryView) {
        this.state = {
          ...this.state,
          loading: false,
          pendingPrivateApproval: { origin: classified.origin, url: classified.url.href },
        };
        this.broadcast();
      }
    }
  }

  private syncNavigationMetadata(contents: Electron.WebContents, loading: boolean, explicitUrl?: string): void {
    const currentUrl = explicitUrl || contents.getURL() || this.state.url;
    const classified = classifyInteractiveUrl(currentUrl);
    const title = contents.getTitle().trim() || this.state.title;
    this.state = {
      ...this.state,
      url: currentUrl,
      title,
      zone: classified.ok ? classified.zone : this.state.zone,
      loading,
      status: this.state.error ? 'error' : loading ? 'loading' : currentUrl ? 'ready' : 'idle',
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      pendingPrivateApproval: undefined,
    };
    if (this.popoutWindow && !this.popoutWindow.isDestroyed()) {
      this.popoutWindow.setTitle(title ? `${title} — 内置浏览器` : '内置浏览器 — Personal Agent');
    }
    this.broadcast();
  }

  private openPopout(): void {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    if (this.popoutWindow && !this.popoutWindow.isDestroyed()) {
      if (this.popoutWindow.isMinimized()) this.popoutWindow.restore();
      this.popoutWindow.show();
      this.popoutWindow.focus();
      return;
    }

    this.detachViewFromMain();
    const popout = new BrowserWindow({
      width: 1120,
      height: 760,
      minWidth: 640,
      minHeight: 480,
      title: this.state.title ? `${this.state.title} — 内置浏览器` : '内置浏览器 — Personal Agent',
      autoHideMenuBar: true,
      show: true,
    });
    this.popoutWindow = popout;

    const fitPopout = () => {
      if (!this.view || this.view.webContents.isDestroyed() || popout.isDestroyed()) return;
      const content = popout.getContentBounds();
      this.view.setBounds({ x: 0, y: 0, width: Math.max(1, content.width), height: Math.max(1, content.height) });
    };

    popout.contentView.addChildView(this.view);
    this.attachedTo = 'popout';
    fitPopout();
    popout.on('resize', fitPopout);
    popout.on('close', () => {
      this.detachViewFromPopout();
      this.popoutWindow = null;
      if (!this.disposed) {
        this.state = { ...this.state, mode: 'sidebar' };
        this.applyLayout();
        this.broadcast();
      }
    });

    this.state = { ...this.state, mode: 'popout' };
    this.broadcast();
  }

  private dockToSidebar(): void {
    if (this.popoutWindow && !this.popoutWindow.isDestroyed()) {
      this.detachViewFromPopout();
      const win = this.popoutWindow;
      this.popoutWindow = null;
      win.close();
    }
    this.state = { ...this.state, mode: 'sidebar' };
    this.applyLayout();
    this.broadcast();
  }

  private detachViewFromMain(): void {
    if (this.attachedTo !== 'main' || !this.view) return;
    const win = this.getMainWindow();
    if (win && !win.isDestroyed()) {
      try {
        win.contentView.removeChildView(this.view);
      } catch {
        // Already removed.
      }
    }
    this.attachedTo = 'none';
  }

  private detachViewFromPopout(): void {
    if (this.attachedTo !== 'popout' || !this.view) return;
    if (this.popoutWindow && !this.popoutWindow.isDestroyed()) {
      try {
        this.popoutWindow.contentView.removeChildView(this.view);
      } catch {
        // Already removed.
      }
    }
    this.attachedTo = 'none';
  }

  private applyLayout(): void {
    if (this.disposed || !this.view || this.view.webContents.isDestroyed()) return;
    if (this.state.mode === 'popout' && this.popoutWindow && !this.popoutWindow.isDestroyed()) return;

    const win = this.getMainWindow();
    const bounds = this.layout.bounds;
    const canAttach = Boolean(
      win && !win.isDestroyed() &&
      this.layout.visible && !this.layout.occluded &&
      this.state.status !== 'idle' &&
      bounds && bounds.width >= MIN_STAGE_WIDTH && bounds.height >= MIN_STAGE_HEIGHT,
    );

    if (!canAttach || !win || !bounds) {
      this.detachViewFromMain();
      return;
    }

    if (this.attachedTo !== 'main') {
      this.detachViewFromPopout();
      win.contentView.addChildView(this.view);
      this.attachedTo = 'main';
    }

    const zoom = win.webContents.getZoomFactor() || 1;
    this.view.setBounds({
      x: Math.round(bounds.x * zoom),
      y: Math.round(bounds.y * zoom),
      width: Math.max(1, Math.round(bounds.width * zoom)),
      height: Math.max(1, Math.round(bounds.height * zoom)),
    });
  }

  private scheduleStillFrame(delayMs: number): void {
    clearTimeout(this.stillFrameTimer);
    this.stillFrameTimer = setTimeout(() => {
      void this.captureStillFrame();
    }, delayMs);
  }

  private async captureStillFrame(): Promise<void> {
    if (this.captureInFlight || this.disposed || this.attachedTo !== 'main' || !this.view || this.view.webContents.isDestroyed()) return;
    this.captureInFlight = true;
    try {
      const hasPasswordInput = await hasVisiblePasswordInput(this.view.webContents);
      if (hasPasswordInput || this.disposed || this.attachedTo !== 'main' || !this.view || this.view.webContents.isDestroyed()) {
        if (hasPasswordInput && this.state.stillFrame) {
          this.state = { ...this.state, stillFrame: undefined };
          this.broadcast();
        }
        return;
      }
      const image = await this.view.webContents.capturePage();
      if (this.disposed || image.isEmpty()) return;
      const resized = image.getSize().width > 960 ? image.resize({ width: 960 }) : image;
      const dataUrl = 'data:image/jpeg;base64,' + resized.toJPEG(72).toString('base64');
      if (dataUrl !== this.state.stillFrame) {
        this.state = { ...this.state, stillFrame: dataUrl };
        this.broadcast();
      }
    } catch {
      // Ignore transient capture errors while page is navigating or closing.
    } finally {
      this.captureInFlight = false;
    }
  }

  private async clearCurrentSiteData(): Promise<void> {
    const classified = classifyInteractiveUrl(this.state.url);
    if (!classified.ok) return;
    const ses = this.ensureSession();
    await ses.clearStorageData({ origin: classified.origin });
    const cookies = await ses.cookies.get({ url: classified.url.href }).catch(() => []);
    await Promise.allSettled(cookies.map((cookie) => ses.cookies.remove(classified.url.href, cookie.name)));
    this.state = { ...this.state, stillFrame: undefined };
    this.broadcast();
    if (this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents.reload();
    }
  }

  private async clearAllData(): Promise<void> {
    this.cancelActiveTakeover('浏览数据已清空，登录接管已取消。');
    for (const popup of [...this.authPopups]) {
      if (!popup.isDestroyed()) popup.destroy();
    }
    this.authPopups.clear();

    this.detachViewFromPopout();
    this.detachViewFromMain();
    if (this.popoutWindow && !this.popoutWindow.isDestroyed()) {
      this.popoutWindow.destroy();
    }
    this.popoutWindow = null;

    if (this.view && !this.view.webContents.isDestroyed()) {
      this.view.webContents.close();
    }
    this.view = null;
    this.allowedPrivate.clear();

    const ses = this.ensureSession();
    await Promise.allSettled([ses.closeAllConnections(), ses.clearData()]);

    this.state = {
      status: 'idle',
      mode: 'sidebar',
      url: '',
      title: '',
      canGoBack: false,
      canGoForward: false,
      loading: false,
      allowedPrivateOrigins: [],
      consoleErrors: [],
    };
    this.broadcast();
  }
}
