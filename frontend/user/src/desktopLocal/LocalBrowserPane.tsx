import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle, ArrowLeft, ArrowRight, Camera, Clock, Compass, ExternalLink, FileText, Globe, Lock, Maximize2,
  Minimize2, MoreHorizontal, Paperclip, RefreshCw, ShieldAlert, ShieldCheck, Terminal, Trash2, X,
} from 'lucide-react';
import { normalizeComparableWebUrl } from '../webSourceFormat';
import type { SessionWebSourceItem } from './localUiHelpers';
import type {
  BrowserPendingTakeover,
  DesktopLocalBridge,
  LocalBrowserCapturedContext,
  LocalInteractiveBrowserAction,
  LocalInteractiveBrowserBounds,
  LocalInteractiveBrowserState,
  LocalWebSource,
} from './contract';

const emptyState: LocalInteractiveBrowserState = {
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

const MIN_STAGE_WIDTH = 200;
const MIN_STAGE_HEIGHT = 140;

const zoneMeta = {
  public: { label: '独立登录态', tone: 'neutral' as const },
  loopback: { label: '本机回环', tone: 'info' as const },
  private: { label: '内网已放行', tone: 'warning' as const },
};

export function LocalBrowserPane({
  bridge,
  sessionId,
  active,
  occluded,
  pendingUrl,
  webSources,
  canAttachPage = false,
  canAttachScreenshot = false,
  screenshotDisabledReason,
  busyTurn = false,
  openWebSource,
  onAttachCapturedPage,
  onTakeoverChange,
  onWidenSidebar,
}: {
  bridge?: DesktopLocalBridge;
  sessionId?: string;
  active: boolean;
  occluded: boolean;
  pendingUrl?: { url: string; nonce: number };
  webSources?: SessionWebSourceItem[];
  canAttachPage?: boolean;
  canAttachScreenshot?: boolean;
  screenshotDisabledReason?: string;
  busyTurn?: boolean;
  openWebSource?: (turnId: string, source: LocalWebSource, trigger: HTMLButtonElement) => void;
  onAttachCapturedPage?: (captured: LocalBrowserCapturedContext, includeScreenshot: boolean) => void;
  onTakeoverChange?: (takeover: BrowserPendingTakeover | undefined) => void;
  onWidenSidebar?: () => void;
}) {
  const supported = Boolean(
    bridge?.browserState && bridge?.browserNavigate && bridge?.browserControl && bridge?.browserSyncLayout,
  );
  const [state, setState] = useState<LocalInteractiveBrowserState>(emptyState);
  const [address, setAddress] = useState('');
  const [editingAddress, setEditingAddress] = useState(false);
  const editingAddressRef = useRef(false);
  editingAddressRef.current = editingAddress;
  const [inputError, setInputError] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [resolvingTakeover, setResolvingTakeover] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const stageRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const lastSyncedRef = useRef('');
  const lastPendingNonce = useRef(0);

  const effectiveOccluded = occluded || consoleOpen;
  const activeTakeover = state.pendingTakeover && (!sessionId || state.pendingTakeover.sessionId === sessionId)
    ? state.pendingTakeover : undefined;
  const expiredTakeover = !activeTakeover && state.expiredTakeover && (!sessionId || state.expiredTakeover.sessionId === sessionId)
    ? state.expiredTakeover : undefined;

  useEffect(() => {
    onTakeoverChange?.(state.pendingTakeover);
  }, [state.pendingTakeover, onTakeoverChange]);

  useEffect(() => {
    if (!activeTakeover) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeTakeover?.callId]);

  const matchedSnapshot = useMemo(() => {
    if (!webSources?.length || !state.url) return undefined;
    const currentKey = normalizeComparableWebUrl(state.url);
    if (!currentKey) return undefined;
    return webSources.find((item) => item.source.snapshotId && normalizeComparableWebUrl(item.source.url) === currentKey);
  }, [webSources, state.url]);

  useEffect(() => {
    if (!supported || !bridge?.browserState) return;
    let stale = false;
    void bridge.browserState().then((res) => {
      if (!stale && res.ok) {
        setState(res.value);
        if (res.value.url && !editingAddressRef.current) setAddress(res.value.url);
      }
    }).catch(() => {});
    const unsubscribe = bridge.onBrowserState?.((next) => {
      setState(next);
      setInputError('');
      if (!editingAddressRef.current) setAddress(next.url);
    });
    return () => {
      stale = true;
      unsubscribe?.();
    };
  }, [bridge, supported]);

  useEffect(() => {
    if (!editingAddress) {
      setAddress(state.url);
    }
  }, [state.url, editingAddress]);

  useEffect(() => {
    if (!active) {
      setConsoleOpen(false);
    }
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'l') {
        event.preventDefault();
        addressRef.current?.focus();
        addressRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [active]);

  const syncBounds = useCallback((force = false) => {
    if (!bridge?.browserSyncLayout) return;
    const el = stageRef.current;
    let bounds: LocalInteractiveBrowserBounds | undefined;
    if (active && el) {
      const rect = el.getBoundingClientRect();
      const width = Math.max(0, Math.round(rect.width));
      const height = Math.max(0, Math.round(rect.height));
      setStageSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
      bounds = {
        x: Math.max(0, Math.round(rect.left)),
        y: Math.max(0, Math.round(rect.top)),
        width,
        height,
      };
    }
    const visible = Boolean(active && state.status !== 'idle' && state.mode === 'sidebar');
    const signature = JSON.stringify({ visible, occluded: effectiveOccluded, bounds: visible ? bounds : undefined });
    if (!force && signature === lastSyncedRef.current) return;
    lastSyncedRef.current = signature;
    void bridge.browserSyncLayout({
      visible,
      occluded: effectiveOccluded,
      bounds: visible ? bounds : undefined,
    }).catch(() => {});
  }, [bridge, active, effectiveOccluded, state.status, state.mode]);

  useEffect(() => {
    syncBounds(true);
    if (!active || !stageRef.current) return;
    const observer = new ResizeObserver(() => syncBounds());
    observer.observe(stageRef.current);
    const onWindowResize = () => syncBounds();
    window.addEventListener('resize', onWindowResize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', onWindowResize);
    };
  }, [active, syncBounds]);

  useEffect(() => () => {
    if (bridge?.browserSyncLayout) {
      void bridge.browserSyncLayout({ visible: false, occluded: false }).catch(() => {});
    }
  }, [bridge]);

  function closeMenu() {
    try {
      menuRef.current?.hidePopover?.();
    } catch {
      // Ignore if already closed.
    }
  }

  const navigateTo = useCallback(async (rawUrl: string) => {
    if (!bridge?.browserNavigate) return;
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      setInputError('请输入网址，例如 https://docs.github.com 或 localhost:5173');
      return;
    }
    setBusyAction(true);
    setInputError('');
    setEditingAddress(false);
    try {
      const res = await bridge.browserNavigate({ url: trimmed });
      if (res.ok) {
        setState(res.value);
        if (res.value.url) setAddress(res.value.url);
      } else {
        setInputError(res.message);
      }
    } catch {
      setInputError('无法发起网页导航。');
    } finally {
      setBusyAction(false);
    }
  }, [bridge]);

  useEffect(() => {
    if (!pendingUrl || pendingUrl.nonce === lastPendingNonce.current) return;
    lastPendingNonce.current = pendingUrl.nonce;
    void navigateTo(pendingUrl.url);
  }, [pendingUrl, navigateTo]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void navigateTo(address);
  }

  async function runControl(action: LocalInteractiveBrowserAction) {
    if (!bridge?.browserControl) return;
    closeMenu();
    setBusyAction(true);
    setInputError('');
    try {
      const res = await bridge.browserControl({ action });
      if (res.ok) {
        setState(res.value);
        if (action === 'clear-all') {
          setAddress('');
          setConsoleOpen(false);
        }
      } else {
        setInputError(res.message);
      }
    } catch {
      setInputError('浏览器操作执行失败。');
    } finally {
      setBusyAction(false);
    }
  }

  async function handlePrivateApproval(allow: boolean) {
    if (!bridge?.browserApprovePrivate || !state.pendingPrivateApproval) return;
    setBusyAction(true);
    setInputError('');
    try {
      const res = await bridge.browserApprovePrivate({
        origin: state.pendingPrivateApproval.origin,
        allow,
      });
      if (res.ok) {
        setState(res.value);
        if (res.value.url) setAddress(res.value.url);
      } else {
        setInputError(res.message);
      }
    } catch {
      setInputError('无法保存内网访问确认。');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleResolveTakeover(action: 'submit' | 'skip') {
    if (!bridge?.browserResolveTakeover || !activeTakeover || resolvingTakeover) return;
    setResolvingTakeover(true);
    setInputError('');
    try {
      const res = await bridge.browserResolveTakeover({ callId: activeTakeover.callId, action });
      if (res.ok) {
        setState(res.value);
      } else {
        setInputError(res.message);
      }
    } catch {
      setInputError('无法提交登录接管结果，请重试。');
    } finally {
      setResolvingTakeover(false);
    }
  }

  async function handleDismissExpired() {
    if (!bridge?.browserDismissExpiredTakeover) return;
    try {
      const res = await bridge.browserDismissExpiredTakeover();
      if (res.ok) setState(res.value);
    } catch {
      // Ignore dismiss failure.
    }
  }

  async function handleCaptureForAssistant(includeScreenshot: boolean, dismissExpired = false) {
    if (!bridge?.browserCaptureContext || !onAttachCapturedPage || capturing) return;
    setCapturing(true);
    setInputError('');
    try {
      const res = await bridge.browserCaptureContext({ includeScreenshot });
      if (res.ok) {
        onAttachCapturedPage(res.value, includeScreenshot);
        if (dismissExpired && bridge.browserDismissExpiredTakeover) {
          void bridge.browserDismissExpiredTakeover().then((next) => {
            if (next.ok) setState(next.value);
          }).catch(() => {});
        }
      } else {
        setInputError(res.message);
      }
    } catch {
      setInputError('无法读取当前侧栏页面内容。');
    } finally {
      setCapturing(false);
    }
  }

  if (!supported) {
    return (
      <div className="local-browser-unavailable">
        <p className="local-side-web-empty-title"><Globe size={14} aria-hidden="true" /> 当前环境不支持侧栏实时浏览</p>
        <p className="muted">请在 Personal Agent 桌面客户端本地模式中使用侧栏内置浏览器。</p>
      </div>
    );
  }

  const isHttps = state.url.startsWith('https://');
  const stageTooNarrow = active && state.status !== 'idle' && state.mode === 'sidebar' &&
    stageSize.width > 0 && (stageSize.width < MIN_STAGE_WIDTH || stageSize.height < MIN_STAGE_HEIGHT);
  const errorCount = state.consoleErrors.filter((item) => item.level === 'error').length;
  const warningCount = state.consoleErrors.length - errorCount;
  const currentZone = state.zone ? zoneMeta[state.zone] : undefined;
  const takeoverRemainingSec = activeTakeover
    ? Math.max(0, Math.ceil((Date.parse(activeTakeover.expiresAt) - nowMs) / 1000))
    : 0;
  const canShowAttachActions = Boolean(
    bridge?.browserCaptureContext && onAttachCapturedPage && state.status !== 'idle' && state.url,
  );

  return (
    <div className="local-browser-pane">
      <div className="local-browser-toolbar">
        <div className="local-browser-nav">
          <button
            type="button"
            className="icon-button local-browser-btn"
            aria-label="后退"
            title="后退"
            disabled={!state.canGoBack || busyAction}
            onClick={() => void runControl('back')}
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button local-browser-btn"
            aria-label="前进"
            title="前进"
            disabled={!state.canGoForward || busyAction}
            onClick={() => void runControl('forward')}
          >
            <ArrowRight size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button local-browser-btn"
            aria-label={state.loading ? '停止加载' : '刷新页面'}
            title={state.loading ? '停止加载' : '刷新页面'}
            disabled={(!state.url && !state.loading) || busyAction}
            onClick={() => void runControl(state.loading ? 'stop' : 'reload')}
          >
            {state.loading ? <X size={14} aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
          </button>
        </div>

        <form className="local-browser-address-form" onSubmit={handleSubmit}>
          <span className="local-browser-scheme-icon" aria-hidden="true">
            {state.zone === 'loopback' ? <Terminal size={12} />
              : state.zone === 'private' ? <ShieldAlert size={12} />
                : isHttps ? <Lock size={12} />
                  : <Globe size={12} />}
          </span>
          <input
            ref={addressRef}
            type="text"
            className="local-browser-address-input"
            aria-label="内置浏览器地址栏"
            placeholder="输入网址或 localhost:5173…"
            autoComplete="off"
            spellCheck={false}
            value={address}
            onFocus={(event) => {
              setEditingAddress(true);
              event.currentTarget.select();
            }}
            onBlur={() => setEditingAddress(false)}
            onChange={(event) => {
              setAddress(event.target.value);
              if (inputError) setInputError('');
            }}
          />
        </form>

        <div className="local-browser-tools">
          <button
            type="button"
            className="icon-button local-browser-btn"
            aria-label={state.mode === 'popout' ? '收回到侧栏' : '弹出独立窗口'}
            title={state.mode === 'popout' ? '收回到侧栏' : '弹出独立窗口'}
            disabled={state.status === 'idle' || busyAction}
            onClick={() => void runControl(state.mode === 'popout' ? 'dock' : 'popout')}
          >
            {state.mode === 'popout' ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="icon-button local-browser-btn local-anchor-browser-menu"
            aria-label="浏览器选项"
            title="浏览器选项"
            popoverTarget={menuId}
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        </div>

        <div ref={menuRef} id={menuId} popover="auto" data-placement="bottom-end" className="local-popover local-popover-browser-menu" role="menu" aria-label="浏览器选项">
          <button
            type="button"
            className="local-browser-menu-item"
            role="menuitem"
            disabled={!state.url || busyAction}
            onClick={() => void runControl('open-external')}
          >
            <ExternalLink size={13} aria-hidden="true" />
            <span>在系统浏览器中打开</span>
          </button>
          <button
            type="button"
            className="local-browser-menu-item"
            role="menuitem"
            disabled={!state.url || busyAction}
            onClick={() => void runControl('clear-site')}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span>清除当前站点登录态</span>
          </button>
          <button
            type="button"
            className="local-browser-menu-item is-danger"
            role="menuitem"
            disabled={busyAction}
            onClick={() => void runControl('clear-all')}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>清空全部浏览数据</span>
          </button>
        </div>
      </div>

      {activeTakeover && (
        <div className="local-browser-banner is-takeover" role="region" aria-label="登录接管操作">
          <div className="local-browser-banner-head">
            <Clock size={14} aria-hidden="true" />
            <strong>
              {activeTakeover.reason === 'login_required' ? '助手需要你先登录此页面' : '页面需你在侧栏完成验证或加载'}
            </strong>
            <span className="local-browser-countdown" aria-live="off">剩余 {takeoverRemainingSec}s</span>
          </div>
          <p className="local-browser-banner-hint">
            请在下方页面完成登录或验证，确认看到目标正文后点击提交；密码和登录态仅保存在本机隔离浏览器中。
          </p>
          <div className="local-browser-banner-actions">
            <button
              type="button"
              className="primary"
              disabled={resolvingTakeover}
              onClick={() => void handleResolveTakeover('submit')}
            >
              {resolvingTakeover ? '正在读取…' : '已完成，交给助手读取'}
            </button>
            <button
              type="button"
              disabled={resolvingTakeover}
              onClick={() => void handleResolveTakeover('skip')}
            >
              跳过
            </button>
          </div>
        </div>
      )}

      {expiredTakeover && (
        <div className="local-browser-banner is-info" role="region" aria-label="接管已超时提示">
          <div className="local-browser-banner-head">
            <Clock size={14} aria-hidden="true" />
            <strong>本轮登录等待已超时</strong>
          </div>
          <p className="local-browser-banner-hint">
            侧栏页面已为你保留；完成登录后，点击下方按钮即可把当前页附带到输入框继续提问。
          </p>
          <div className="local-browser-banner-actions">
            <button
              type="button"
              className="primary"
              disabled={capturing || !canAttachPage || busyTurn}
              title={!canAttachPage ? '当前服务器暂不支持附带侧栏网页上下文' : undefined}
              onClick={() => void handleCaptureForAssistant(false, true)}
            >
              {capturing ? '正在提取…' : '附带当前页继续提问'}
            </button>
            <button type="button" onClick={() => void handleDismissExpired()}>
              关闭
            </button>
          </div>
        </div>
      )}

      {inputError && (
        <p className="local-browser-banner is-error" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{inputError}</span>
        </p>
      )}

      {state.pendingPrivateApproval && (
        <div className="local-browser-banner is-warning" role="region" aria-label="内网访问确认">
          <div className="local-browser-banner-head">
            <ShieldAlert size={14} aria-hidden="true" />
            <strong>确认访问内网地址</strong>
          </div>
          <p className="local-browser-banner-url">{state.pendingPrivateApproval.origin}</p>
          <p className="local-browser-banner-hint">首次访问该内网来源需你确认；公网网页无法跨站访问内网或本机服务。</p>
          <div className="local-browser-banner-actions">
            <button
              type="button"
              className="primary"
              disabled={busyAction}
              onClick={() => void handlePrivateApproval(true)}
            >
              允许访问
            </button>
            <button
              type="button"
              disabled={busyAction}
              onClick={() => void handlePrivateApproval(false)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {state.error && !state.pendingPrivateApproval && (
        <div className="local-browser-banner is-error" role="alert">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{state.error}</span>
          {state.url && (
            <button type="button" className="local-browser-banner-retry" onClick={() => void runControl('reload')}>
              重试
            </button>
          )}
        </div>
      )}

      <div ref={stageRef} className="local-browser-stage" data-state={state.status}>
        {state.status === 'idle' ? (
          <div className="local-browser-launchpad">
            <Compass size={22} className="local-browser-launchpad-icon" aria-hidden="true" />
            <h3>侧栏内置浏览器</h3>
            <p className="muted">使用与账号隔离的独立登录态浏览网页，或直接预览本机开发服务。</p>
            <div className="local-browser-quick-links">
              <button
                type="button"
                className="local-browser-quick-chip"
                onClick={() => void navigateTo('http://localhost:5173')}
              >
                <Terminal size={12} aria-hidden="true" />
                <span>localhost:5173</span>
              </button>
              <button
                type="button"
                className="local-browser-quick-chip"
                onClick={() => void navigateTo('http://localhost:3000')}
              >
                <Terminal size={12} aria-hidden="true" />
                <span>localhost:3000</span>
              </button>
            </div>
            <button
              type="button"
              className="local-browser-focus-bar"
              onClick={() => addressRef.current?.focus()}
            >
              输入任意公开网址或内网地址开始浏览
            </button>
          </div>
        ) : state.mode === 'popout' ? (
          <div className="local-browser-placeholder">
            <Maximize2 size={20} aria-hidden="true" />
            <strong>已在独立窗口中浏览</strong>
            <p className="muted">{state.title || state.url}</p>
            <div className="local-browser-placeholder-actions">
              <button type="button" className="primary" onClick={() => void runControl('dock')}>
                收回到侧栏
              </button>
              <button type="button" onClick={() => void runControl('popout')}>
                置前窗口
              </button>
            </div>
          </div>
        ) : stageTooNarrow ? (
          <div className="local-browser-placeholder">
            <AlertTriangle size={18} aria-hidden="true" />
            <strong>侧栏空间较窄</strong>
            <p className="muted">拉宽右侧栏或弹出独立窗口即可正常查看网页。</p>
            <div className="local-browser-placeholder-actions">
              {onWidenSidebar && (
                <button type="button" className="primary" onClick={onWidenSidebar}>
                  拉宽侧栏
                </button>
              )}
              <button type="button" onClick={() => void runControl('popout')}>
                弹出独立窗口
              </button>
            </div>
          </div>
        ) : effectiveOccluded ? (
          state.stillFrame ? (
            <img className="local-browser-still" src={state.stillFrame} alt={state.title || '网页预览画面'} />
          ) : (
            <div className="local-browser-placeholder is-subtle">
              <Globe size={18} aria-hidden="true" />
              <p className="muted">{state.title || state.url || '页面已暂隐，关闭弹层后自动恢复'}</p>
            </div>
          )
        ) : (
          <div className="local-browser-live-backdrop" aria-live="polite">
            {state.loading && <span className="muted" role="status">正在加载页面…</span>}
          </div>
        )}

        {consoleOpen && (
          <div className="local-browser-console-sheet" role="region" aria-label="页面控制台日志">
            <div className="local-browser-console-head">
              <strong>页面控制台（{state.consoleErrors.length}）</strong>
              <div className="local-browser-console-actions">
                {state.consoleErrors.length > 0 && (
                  <button type="button" onClick={() => void runControl('clear-console')}>清空</button>
                )}
                <button type="button" className="icon-button" aria-label="关闭控制台日志" onClick={() => setConsoleOpen(false)}>
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
            {state.consoleErrors.length === 0 ? (
              <p className="muted local-browser-console-empty">当前页面暂无控制台警告或报错。</p>
            ) : (
              <ul className="local-browser-console-list" role="list">
                {[...state.consoleErrors].reverse().map((item) => (
                  <li key={item.id} className="local-browser-console-item" data-level={item.level}>
                    <span className="local-browser-console-badge">{item.level === 'error' ? '错误' : '警告'}</span>
                    <div className="local-browser-console-body">
                      <p>{item.message}</p>
                      {(item.source || item.line) && (
                        <small>{[item.source, item.line ? `L${item.line}` : ''].filter(Boolean).join(':')}</small>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <footer className="local-browser-footer">
        <span className="local-browser-zone" data-tone={currentZone?.tone ?? 'neutral'}>
          <ShieldCheck size={12} aria-hidden="true" />
          <span>{currentZone?.label ?? '独立登录态'}</span>
        </span>
        {state.allowedPrivateOrigins.length > 0 && (
          <span className="local-browser-footer-note" title={state.allowedPrivateOrigins.join('\n')}>
            已放行 {state.allowedPrivateOrigins.length} 个内网源
          </span>
        )}
        <div className="local-browser-footer-actions">
          {canShowAttachActions && (
            <>
              <button
                type="button"
                className="local-browser-attach-btn"
                disabled={capturing || busyTurn || !canAttachPage}
                title={!canAttachPage
                  ? '当前服务器暂不支持附带侧栏网页上下文'
                  : '附带当前页正文与控制台报错到输入框（不含截图）'}
                onClick={() => void handleCaptureForAssistant(false)}
              >
                <Paperclip size={12} aria-hidden="true" />
                <span>{capturing ? '提取中…' : '附带给助手'}</span>
              </button>
              <button
                type="button"
                className="local-browser-attach-btn"
                disabled={capturing || busyTurn || !canAttachPage || !canAttachScreenshot}
                title={!canAttachPage
                  ? '当前服务器暂不支持附带侧栏网页上下文'
                  : !canAttachScreenshot
                    ? (screenshotDisabledReason || '当前模型不支持视觉且服务端未配置视觉模型')
                    : '附带当前页正文、控制台报错与视口截图到输入框'}
                onClick={() => void handleCaptureForAssistant(true)}
              >
                <Camera size={12} aria-hidden="true" />
                <span>+ 截图</span>
              </button>
            </>
          )}
          {matchedSnapshot && openWebSource && (
            <button
              type="button"
              className="local-browser-snapshot-btn"
              aria-haspopup="dialog"
              title="查看助手为该页保存的文字快照"
              onClick={(event) => openWebSource(matchedSnapshot.turnId, matchedSnapshot.source, event.currentTarget)}
            >
              <FileText size={12} aria-hidden="true" />
              <span>快照</span>
            </button>
          )}
          <button
            type="button"
            className={errorCount > 0 ? 'local-browser-console-toggle has-errors' : 'local-browser-console-toggle'}
            aria-expanded={consoleOpen}
            onClick={() => setConsoleOpen((open) => !open)}
          >
            <Terminal size={12} aria-hidden="true" />
            <span>
              {errorCount > 0
                ? `${errorCount} 报错${warningCount > 0 ? ` · ${warningCount} 警告` : ''}`
                : warningCount > 0 ? `${warningCount} 警告` : '控制台'}
            </span>
          </button>
        </div>
      </footer>
    </div>
  );
}
