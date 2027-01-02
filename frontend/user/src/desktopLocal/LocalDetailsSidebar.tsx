import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import {
  AlertTriangle, AtSign, Check, ChevronRight, Copy, ExternalLink, Files, Folder, FolderOpen, Globe, List, MessageSquare,
  PanelRightClose, RefreshCw, Settings2,
} from 'lucide-react';
import { FileTypeIcon, filePresentation } from '../FileTypeIcon';
import { keepDrawerFocus } from '../drawerFocus';
import { safeExternalLink } from '../links';
import {
  formatWebSourceTarget, isPlainPrimaryClick, primaryExternalModifierLabel, stripSnapshotFragment,
  webSourceCaptureLabel,
} from '../webSourceFormat';
import { LocalArtifactPreview } from './LocalArtifactPreview';
import { LocalBrowserPane } from './LocalBrowserPane';
import { ArtifactCard } from './LocalTurnFiles';
import { listTraceAttempts } from './localTraceModel';
import {
  formatClockTime, formatCompactTokens, formatFileSize, shortSessionId, workspaceShortLabel,
  type SessionArtifactItem, type SessionWebSourceItem, type TokenUsageSummary,
} from './localUiHelpers';
import type {
  ArtifactPreview, BrowserPendingTakeover, DesktopLocalBridge, LocalBrowserCapturedContext, LocalExecution,
  LocalProject, LocalSession, LocalTurn, LocalWebSource, WorkspaceBrowseEntry, WorkspaceDirectoryListing, WorkspaceStatus,
} from './contract';

type RightTab = 'files' | 'web' | 'outline';
type WebViewMode = 'live' | 'snapshots';
const tabOrder: RightTab[] = ['files', 'web', 'outline'];

const statusLabels: Record<WorkspaceStatus | 'checking', string> = {
  unbound: '未绑定工作区',
  ready: '已就绪',
  missing: '目录不存在或已移动',
  'not-directory': '该路径不是目录',
  'permission-denied': '无权访问目录',
  unavailable: '目录暂不可用',
  checking: '检查中…',
};

type DirCache = Record<string, { listing?: WorkspaceDirectoryListing; loading?: boolean; error?: string }>;

export function LocalDetailsSidebar({
  bridge, project, session, turns, byTurn, artifacts, webSources, workspaceStatus, sessionUsage, sessionStepCount,
  hidden, drawer, busy, browserOccluded = false, browserOpenRequest, browserRevealNonce = 0,
  canAttachPage = false, canAttachScreenshot = false, screenshotDisabledReason, busyTurn = false,
  close, closeRef, pickWorkspace, editProject, locateTurn, insertReference, openWebSource,
  onAttachCapturedPage, onTakeoverChange, onBrowserWideModeChange, onWidenSidebar,
}: {
  bridge?: DesktopLocalBridge;
  project?: LocalProject;
  session?: LocalSession;
  turns: LocalTurn[];
  byTurn: Map<string, LocalExecution[]>;
  artifacts: SessionArtifactItem[];
  webSources: SessionWebSourceItem[];
  workspaceStatus: WorkspaceStatus | 'checking';
  sessionUsage?: TokenUsageSummary;
  sessionStepCount: number;
  hidden: boolean;
  drawer: boolean;
  busy: boolean;
  browserOccluded?: boolean;
  browserOpenRequest?: { url: string; nonce: number };
  browserRevealNonce?: number;
  canAttachPage?: boolean;
  canAttachScreenshot?: boolean;
  screenshotDisabledReason?: string;
  busyTurn?: boolean;
  close: () => void;
  closeRef: RefObject<HTMLButtonElement | null>;
  pickWorkspace: (trigger: HTMLElement | null) => void;
  editProject: (trigger: HTMLButtonElement) => void;
  locateTurn: (turnId: string) => void;
  insertReference: (relativePath: string) => void;
  openWebSource: (turnId: string, source: LocalWebSource, trigger: HTMLButtonElement) => void;
  onAttachCapturedPage?: (captured: LocalBrowserCapturedContext, includeScreenshot: boolean) => void;
  onTakeoverChange?: (takeover: BrowserPendingTakeover | undefined) => void;
  onBrowserWideModeChange?: (wide: boolean) => void;
  onWidenSidebar?: () => void;
}) {
  const interactiveBrowserSupported = Boolean(bridge?.browserNavigate && bridge?.browserSyncLayout);
  const [tab, setTab] = useState<RightTab>('files');
  const [webMode, setWebMode] = useState<WebViewMode>(() => (interactiveBrowserSupported ? 'live' : 'snapshots'));
  const [pendingBrowserUrl, setPendingBrowserUrl] = useState<{ url: string; nonce: number }>();
  const pendingNonceRef = useRef(0);
  const lastExternalRequestNonce = useRef(0);
  const lastRevealNonce = useRef(0);
  const [dirs, setDirs] = useState<DirCache>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [previewState, setPreviewState] = useState<{ name: string; file?: ArtifactPreview; loading: boolean; error: string }>();
  const [copiedKey, setCopiedKey] = useState('');
  const copyTimer = useRef<number>(0);
  const filesTabRef = useRef<HTMLButtonElement>(null);
  const webTabRef = useRef<HTMLButtonElement>(null);
  const outlineTabRef = useRef<HTMLButtonElement>(null);
  const previewTriggerRef = useRef<HTMLElement | null>(null);
  const projectKey = `${project?.id ?? ''}:${project?.workspacePath ?? ''}`;
  const lastProjectKey = useRef(projectKey);

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  const openUrlInLiveBrowser = useCallback((rawUrl: string) => {
    const cleanUrl = stripSnapshotFragment(rawUrl);
    if (!cleanUrl) return;
    setTab('web');
    if (interactiveBrowserSupported) {
      setWebMode('live');
      setPendingBrowserUrl({ url: cleanUrl, nonce: ++pendingNonceRef.current });
    }
  }, [interactiveBrowserSupported]);

  useEffect(() => {
    if (!browserOpenRequest || browserOpenRequest.nonce === lastExternalRequestNonce.current) return;
    lastExternalRequestNonce.current = browserOpenRequest.nonce;
    openUrlInLiveBrowser(browserOpenRequest.url);
  }, [browserOpenRequest, openUrlInLiveBrowser]);

  useEffect(() => {
    if (!browserRevealNonce || browserRevealNonce === lastRevealNonce.current) return;
    lastRevealNonce.current = browserRevealNonce;
    setTab('web');
    if (interactiveBrowserSupported) setWebMode('live');
  }, [browserRevealNonce, interactiveBrowserSupported]);

  const loadDirectory = useCallback(async (relPath: string) => {
    if (!bridge?.workspaceBrowse || !project?.id || !project.workspacePath) return;
    setDirs((current) => ({ ...current, [relPath]: { ...current[relPath], loading: true, error: undefined } }));
    try {
      const result = await bridge.workspaceBrowse({ projectId: project.id, path: relPath });
      if (result.ok) {
        setDirs((current) => ({ ...current, [relPath]: { listing: result.value, loading: false } }));
      } else {
        setDirs((current) => ({ ...current, [relPath]: { ...current[relPath], loading: false, error: result.message } }));
      }
    } catch {
      setDirs((current) => ({ ...current, [relPath]: { ...current[relPath], loading: false, error: '无法读取目录内容。' } }));
    }
  }, [bridge, project?.id, project?.workspacePath]);

  useEffect(() => {
    onBrowserWideModeChange?.(Boolean(!hidden && !drawer && tab === 'web' && webMode === 'live' && interactiveBrowserSupported));
  }, [hidden, drawer, tab, webMode, interactiveBrowserSupported, onBrowserWideModeChange]);

  useEffect(() => () => {
    onBrowserWideModeChange?.(false);
  }, [onBrowserWideModeChange]);

  useEffect(() => {
    if (lastProjectKey.current !== projectKey) {
      lastProjectKey.current = projectKey;
      setDirs({});
      setExpanded({});
    }
  }, [projectKey]);

  useEffect(() => {
    if (hidden || tab !== 'files' || !project?.id || !project.workspacePath || workspaceStatus !== 'ready') return;
    if (!dirs['.']?.listing && !dirs['.']?.loading) {
      void loadDirectory('.');
    }
  }, [hidden, tab, project?.id, project?.workspacePath, workspaceStatus, dirs, loadDirectory]);

  function refreshRoot() {
    setDirs({});
    setExpanded({});
    void loadDirectory('.');
  }

  function toggleFolder(entry: WorkspaceBrowseEntry) {
    const nextOpen = !expanded[entry.path];
    setExpanded((current) => ({ ...current, [entry.path]: nextOpen }));
    if (nextOpen && !dirs[entry.path]?.listing && !dirs[entry.path]?.loading) {
      void loadDirectory(entry.path);
    }
  }

  async function openPreview(entry: WorkspaceBrowseEntry, trigger: HTMLElement) {
    if (!bridge?.workspacePreview || !project?.id) return;
    previewTriggerRef.current = trigger;
    setPreviewState({ name: entry.name, loading: true, error: '' });
    try {
      const result = await bridge.workspacePreview({ projectId: project.id, path: entry.path });
      if (result.ok) {
        setPreviewState({ name: entry.name, file: result.value, loading: false, error: '' });
      } else {
        setPreviewState({ name: entry.name, loading: false, error: result.message });
      }
    } catch {
      setPreviewState({ name: entry.name, loading: false, error: '无法预览该文件。' });
    }
  }

  async function revealPath(relPath?: string) {
    if (!bridge?.workspaceReveal || !project?.id) return;
    await bridge.workspaceReveal({ projectId: project.id, path: relPath }).catch(() => {});
  }

  async function copyValue(key: string, text: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedKey(''), 1400);
    } catch {
      // Ignore clipboard rejection.
    }
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = tabOrder.indexOf(tab);
    const next: RightTab = event.key === 'Home' ? tabOrder[0]
      : event.key === 'End' ? tabOrder[tabOrder.length - 1]
        : event.key === 'ArrowRight' ? tabOrder[(index + 1) % tabOrder.length]
          : tabOrder[(index - 1 + tabOrder.length) % tabOrder.length];
    setTab(next);
    const targetRef = next === 'files' ? filesTabRef : next === 'web' ? webTabRef : outlineTabRef;
    targetRef.current?.focus();
  }

  function renderEntries(relPath: string, depth: number) {
    const state = dirs[relPath];
    if (state?.loading && !state.listing) {
      return <p className="muted local-tree-state" role="status">正在读取目录…</p>;
    }
    if (state?.error) {
      return <div className="local-tree-error">
        <p className="error" role="alert">{state.error}</p>
        <button type="button" onClick={() => void loadDirectory(relPath)}>重试</button>
      </div>;
    }
    const listing = state?.listing;
    if (!listing) return null;
    if (!listing.entries.length) {
      return <p className="muted local-tree-state">{depth === 0 ? '工作区目录为空' : '空目录'}</p>;
    }
    return <>
      <ul className="local-file-tree" role="list">
        {listing.entries.map((entry) => {
          const isDir = entry.kind === 'directory';
          const isOpen = Boolean(expanded[entry.path]);
          const indentStyle = { paddingInlineStart: `${8 + depth * 14}px` };
          return <li key={entry.path} className="local-tree-node">
            <div className="local-tree-row">
              {isDir ? (
                <button
                  type="button"
                  className="local-tree-entry"
                  style={indentStyle}
                  aria-expanded={isOpen}
                  title={entry.path}
                  onClick={() => toggleFolder(entry)}
                >
                  <ChevronRight size={13} className={isOpen ? 'local-tree-caret is-open' : 'local-tree-caret'} aria-hidden="true" />
                  {isOpen ? <FolderOpen size={14} className="local-tree-folder-icon" aria-hidden="true" />
                    : <Folder size={14} className="local-tree-folder-icon" aria-hidden="true" />}
                  <span className="local-tree-name">{entry.name}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="local-tree-entry"
                  style={indentStyle}
                  title={entry.path}
                  disabled={!bridge?.workspacePreview || entry.kind === 'other'}
                  onClick={(event) => void openPreview(entry, event.currentTarget)}
                >
                  <span className="local-tree-caret-spacer" aria-hidden="true" />
                  <FileTypeIcon type={filePresentation(entry.name)} />
                  <span className="local-tree-name">{entry.name}</span>
                  {entry.size !== undefined && <span className="local-tree-size">{formatFileSize(entry.size)}</span>}
                </button>
              )}
              <div className="local-row-actions local-tree-actions">
                <button
                  type="button"
                  className="icon-button local-row-action"
                  aria-label={`引用 ${entry.path} 到输入框`}
                  title="引用到输入框 (@)"
                  onClick={() => insertReference(entry.path)}
                >
                  <AtSign size={13} aria-hidden="true" />
                </button>
                {bridge?.workspaceReveal && (
                  <button
                    type="button"
                    className="icon-button local-row-action"
                    aria-label={`在访达中定位 ${entry.name}`}
                    title="在访达中定位"
                    onClick={() => void revealPath(entry.path)}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
            {isDir && isOpen && renderEntries(entry.path, depth + 1)}
          </li>;
        })}
      </ul>
      {listing.truncated && <p className="muted local-tree-state">仅展示前 200 项，更多文件可通过对话搜索。</p>}
    </>;
  }

  const wsShort = workspaceShortLabel(project?.workspacePath, '未绑定工作区');
  const workspaceIssue = Boolean(project?.workspacePath && workspaceStatus !== 'ready' && workspaceStatus !== 'checking');

  return <aside
    className="conversation-sidebar local-details-sidebar"
    id="conversation-sidebar"
    aria-label="工作区侧栏"
    hidden={hidden}
    role={drawer ? 'dialog' : undefined}
    aria-modal={drawer && !hidden || undefined}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && drawer && !event.defaultPrevented && !previewState) close();
      if (drawer) keepDrawerFocus(event);
    }}
  >
    <header className="conversation-sidebar-heading">
      <h2>工作区</h2>
      <button ref={closeRef} type="button" className="icon-button" aria-label="收起工作区侧栏" title="收起工作区侧栏" onClick={close}>
        <PanelRightClose size={17} />
      </button>
    </header>

    <div className="conversation-sidebar-header">
      <div className="sidebar-tabs" role="tablist" aria-label="工作区视图" onKeyDown={onTabKeyDown}>
        <button
          ref={filesTabRef}
          id="local-side-tab-files"
          type="button"
          role="tab"
          aria-selected={tab === 'files'}
          tabIndex={tab === 'files' ? 0 : -1}
          onClick={() => setTab('files')}
        >
          <Files size={14} aria-hidden="true" />
          <span>文件</span>
          {artifacts.length > 0 && <span className="local-side-badge">{artifacts.length}</span>}
        </button>
        <button
          ref={webTabRef}
          id="local-side-tab-web"
          type="button"
          role="tab"
          aria-selected={tab === 'web'}
          tabIndex={tab === 'web' ? 0 : -1}
          onClick={() => setTab('web')}
        >
          <Globe size={14} aria-hidden="true" />
          <span>网页</span>
          {webSources.length > 0 && <span className="local-side-badge">{webSources.length}</span>}
        </button>
        <button
          ref={outlineTabRef}
          id="local-side-tab-outline"
          type="button"
          role="tab"
          aria-selected={tab === 'outline'}
          tabIndex={tab === 'outline' ? 0 : -1}
          onClick={() => setTab('outline')}
        >
          <List size={14} aria-hidden="true" />
          <span>大纲</span>
          {turns.length > 0 && <span className="local-side-badge">{turns.length}</span>}
        </button>
      </div>
    </div>

    <div className="sidebar-content local-side-content" role="tabpanel" aria-labelledby="local-side-tab-files" hidden={tab !== 'files'}>
      {!project ? (
        <p className="sidebar-empty muted"><FolderOpen size={15} aria-hidden="true" /> 打开工作区后可浏览目录文件。</p>
      ) : <>
        <div className="local-side-ws-strip">
          <div className="local-side-ws-identity" title={project.workspacePath ?? '尚未绑定目录'}>
            <span className="local-status-dot" data-tone={workspaceIssue ? 'danger' : workspaceStatus === 'ready' ? 'success' : 'neutral'} aria-hidden="true" />
            <strong>{wsShort}</strong>
          </div>
          <div className="local-side-ws-actions">
            <button
              type="button"
              className="icon-button local-side-icon"
              aria-label={project.workspacePath ? '更换工作区目录' : '绑定工作区目录'}
              title={project.workspacePath ? '更换目录' : '绑定目录'}
              disabled={busy}
              onClick={(event) => pickWorkspace(event.currentTarget)}
            >
              <FolderOpen size={14} aria-hidden="true" />
            </button>
            {project.workspacePath && workspaceStatus === 'ready' && bridge?.workspaceReveal && (
              <button
                type="button"
                className="icon-button local-side-icon"
                aria-label="在访达中打开工作区"
                title="在访达中打开"
                onClick={() => void revealPath('.')}
              >
                <ExternalLink size={14} aria-hidden="true" />
              </button>
            )}
            {project.workspacePath && workspaceStatus === 'ready' && bridge?.workspaceBrowse && (
              <button
                type="button"
                className="icon-button local-side-icon"
                aria-label="刷新工作区文件"
                title="刷新目录"
                disabled={Boolean(dirs['.']?.loading)}
                onClick={refreshRoot}
              >
                <RefreshCw size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {artifacts.length > 0 && bridge && (
          <details className="local-side-section" open>
            <summary className="local-side-section-title">
              <ChevronRight size={13} className="local-side-caret" aria-hidden="true" />
              <span>本会话产物</span>
              <span className="local-side-count">{artifacts.length}</span>
            </summary>
            <div className="local-side-artifacts">
              {artifacts.map((item) => {
                const timeText = formatClockTime(item.at);
                const subtitle = [item.kindLabel, timeText].filter(Boolean).join(' · ');
                return (
                  <ArtifactCard
                    key={item.path}
                    execution={item.execution}
                    index={item.index}
                    name={item.name}
                    subtitle={subtitle}
                    bridge={bridge}
                  />
                );
              })}
            </div>
          </details>
        )}

        <div className="local-side-section">
          <p className="local-side-section-heading">目录文件</p>
          {!project.workspacePath ? (
            <div className="local-side-empty-card">
              <p className="muted">尚未绑定本地工作区目录。</p>
              <button type="button" disabled={busy} onClick={(event) => pickWorkspace(event.currentTarget)}>
                绑定目录
              </button>
            </div>
          ) : workspaceIssue ? (
            <div className="local-side-empty-card">
              <p className="local-side-warning"><AlertTriangle size={14} aria-hidden="true" /> {statusLabels[workspaceStatus]}</p>
              <button type="button" disabled={busy} onClick={(event) => pickWorkspace(event.currentTarget)}>
                重新定位目录
              </button>
            </div>
          ) : !bridge?.workspaceBrowse ? (
            <p className="muted local-tree-state">当前环境不支持目录浏览。</p>
          ) : (
            renderEntries('.', 0)
          )}
        </div>
      </>}
    </div>

    <div
      className={tab === 'web' && webMode === 'live' && interactiveBrowserSupported
        ? 'sidebar-content local-side-content local-side-web-panel is-live'
        : 'sidebar-content local-side-content local-side-web-panel'}
      role="tabpanel"
      aria-labelledby="local-side-tab-web"
      hidden={tab !== 'web'}
    >
      {interactiveBrowserSupported && (
        <div className="local-web-mode-bar" role="group" aria-label="网页视图模式">
          <button
            type="button"
            className="local-web-mode-btn"
            aria-pressed={webMode === 'live'}
            onClick={() => setWebMode('live')}
          >
            实时浏览
          </button>
          <button
            type="button"
            className="local-web-mode-btn"
            aria-pressed={webMode === 'snapshots'}
            onClick={() => setWebMode('snapshots')}
          >
            <span>已存快照</span>
            {webSources.length > 0 && <span className="local-side-badge">{webSources.length}</span>}
          </button>
        </div>
      )}

      {interactiveBrowserSupported && (
        <div className="local-web-live-shell" hidden={webMode !== 'live'}>
          <LocalBrowserPane
            bridge={bridge}
            sessionId={session?.id}
            active={!hidden && tab === 'web' && webMode === 'live'}
            occluded={Boolean(browserOccluded || previewState)}
            pendingUrl={pendingBrowserUrl}
            webSources={webSources}
            canAttachPage={canAttachPage}
            canAttachScreenshot={canAttachScreenshot}
            screenshotDisabledReason={screenshotDisabledReason}
            busyTurn={busyTurn}
            openWebSource={openWebSource}
            onAttachCapturedPage={onAttachCapturedPage}
            onTakeoverChange={onTakeoverChange}
            onWidenSidebar={onWidenSidebar}
          />
        </div>
      )}

      <div className="local-web-snapshots-shell" hidden={interactiveBrowserSupported && webMode !== 'snapshots'}>
      {!session ? (
        <p className="sidebar-empty muted"><Globe size={15} aria-hidden="true" /> 开始会话后可查看本会话引用的网页资料。</p>
      ) : webSources.length === 0 ? (
        <div className="local-side-empty-card">
          <p className="local-side-web-empty-title"><Globe size={14} aria-hidden="true" /> 本会话还没有网页资料</p>
          <p className="muted">当助手通过内置浏览器或联网工具读取公开网页时，保存的快照和引用来源会汇总在这里。</p>
        </div>
      ) : (
        <div className="local-side-section">
          <div className="local-side-web-summary">
            <span className="local-side-section-heading">本会话网页资料</span>
            <span className="local-side-count">{webSources.length} 份</span>
          </div>
          <ul className="local-side-web-list" role="list">
            {webSources.map((item) => {
              const { source, turnId, turnIndex } = item;
              const displayUrl = formatWebSourceTarget(source.url) || source.url;
              const href = source.url.includes('[已脱敏]') ? '' : stripSnapshotFragment(safeExternalLink(source.url));
              const clock = formatClockTime(source.fetchedAt);
              const method = source.captureMethod ?? source.kind ?? 'page_body';
              const mod = primaryExternalModifierLabel();
              return (
                <li key={item.key} className="local-side-web-card">
                  <div className="local-side-web-meta">
                    <span className="local-side-web-badge" data-method={method}>
                      {webSourceCaptureLabel(source)}
                    </span>
                    {source.clipped && <span className="local-side-web-flag">已截断</span>}
                    <span className="local-side-web-turn">#{turnIndex}</span>
                    {clock && <time className="local-side-web-time" dateTime={source.fetchedAt}>{clock}</time>}
                  </div>
                  {interactiveBrowserSupported && href ? (
                    <a
                      className="local-side-web-main"
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={`${href}（点击在侧栏打开，${mod}+点击在系统浏览器打开）`}
                      onClick={(event) => {
                        if (!isPlainPrimaryClick(event)) return;
                        event.preventDefault();
                        openUrlInLiveBrowser(href);
                      }}
                    >
                      <span className="local-side-web-title">{source.title || displayUrl}</span>
                      {displayUrl && <span className="local-side-web-url">{displayUrl}</span>}
                    </a>
                  ) : source.snapshotId ? (
                    <button
                      type="button"
                      className="local-side-web-main"
                      aria-haspopup="dialog"
                      title={source.url}
                      onClick={(event) => openWebSource(turnId, source, event.currentTarget)}
                    >
                      <span className="local-side-web-title">{source.title || displayUrl}</span>
                      {displayUrl && <span className="local-side-web-url">{displayUrl}</span>}
                    </button>
                  ) : href ? (
                    <a
                      className="local-side-web-main"
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={source.url}
                    >
                      <span className="local-side-web-title">{source.title || displayUrl}</span>
                      {displayUrl && <span className="local-side-web-url">{displayUrl}</span>}
                    </a>
                  ) : (
                    <div className="local-side-web-main">
                      <span className="local-side-web-title">{source.title || displayUrl}</span>
                      {displayUrl && <span className="local-side-web-url">{displayUrl}</span>}
                    </div>
                  )}
                  <div className="local-side-web-actions">
                    {source.snapshotId && (
                      <button
                        type="button"
                        className="local-side-web-action"
                        aria-haspopup="dialog"
                        onClick={(event) => openWebSource(turnId, source, event.currentTarget)}
                      >
                        查看快照
                      </button>
                    )}
                    {href && (
                      <a
                        className="local-side-web-action"
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        原网页 <ExternalLink size={11} aria-hidden="true" />
                      </a>
                    )}
                    <button
                      type="button"
                      className="local-side-web-action is-locate"
                      onClick={() => locateTurn(turnId)}
                    >
                      定位 #{turnIndex}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      </div>
    </div>

    <div className="sidebar-content local-side-content" role="tabpanel" aria-labelledby="local-side-tab-outline" hidden={tab !== 'outline'}>
      {!session ? (
        <p className="sidebar-empty muted"><MessageSquare size={15} aria-hidden="true" /> 开始会话后可查看问题大纲与会话信息。</p>
      ) : <>
        <div className="local-side-section">
          <p className="local-side-section-heading">本会话问题</p>
          {turns.length === 0 ? (
            <p className="sidebar-empty muted"><MessageSquare size={14} aria-hidden="true" /> 还没有提问记录。</p>
          ) : (
            <ol className="local-outline-list">
              {turns.map((turn, index) => {
                const question = turn.messages.find(({ role }) => role === 'user')?.content.trim() || '（无文本消息）';
                const turnExecs = byTurn.get(turn.id) ?? [];
                const pendingCount = turnExecs.filter(({ state, command }) => state === 'pending' && !command).length;
                const stepCount = listTraceAttempts(turn, turnExecs).reduce((sum, a) => sum + a.visibleSteps.length, 0);
                const runStatus = turn.modelRun?.status;
                const statusTone = pendingCount > 0 ? 'warning'
                  : runStatus === 'running' ? 'active'
                    : runStatus === 'failed' || runStatus === 'interrupted' ? 'danger'
                      : 'done';
                const statusText = pendingCount > 0 ? `${pendingCount} 待审批`
                  : runStatus === 'running' ? '运行中'
                    : runStatus === 'failed' ? '失败'
                      : runStatus === 'interrupted' ? '已中断'
                        : stepCount > 0 ? `${stepCount} 步` : '已完成';
                const clock = formatClockTime(turn.modelRun?.finishedAt ?? turn.createdAt);
                return <li key={turn.id}>
                  <button
                    type="button"
                    className="local-outline-item"
                    title={question}
                    onClick={() => locateTurn(turn.id)}
                  >
                    <span className="local-outline-head">
                      <span className="local-outline-index">#{index + 1}</span>
                      <span className="local-outline-status" data-tone={statusTone}>{statusText}</span>
                      {clock && <span className="local-outline-time">{clock}</span>}
                    </span>
                    <span className="local-outline-text">{question}</span>
                  </button>
                </li>;
              })}
            </ol>
          )}
        </div>

        {project && (
          <div className="local-side-info-card">
            <div className="local-side-info-head">
              <strong>工作区与会话信息</strong>
              <button
                type="button"
                className="icon-button local-side-icon"
                aria-label="编辑工作区设置与指令"
                title="工作区设置与指令"
                disabled={busy}
                onClick={(event) => editProject(event.currentTarget)}
              >
                <Settings2 size={14} aria-hidden="true" />
              </button>
            </div>
            <dl className="local-side-dl">
              <dt>工作区</dt>
              <dd title={project.name}>{project.name}</dd>
              <dt>工作区指令</dt>
              <dd>{project.instructions.trim() ? `已配置（${project.instructions.trim().length} 字）` : '未配置'}</dd>
              {project.workspacePath && <>
                <dt>工作区路径</dt>
                <dd className="local-side-copy-row">
                  <span className="local-side-mono" title={project.workspacePath}>{project.workspacePath}</span>
                  <button
                    type="button"
                    className="icon-button local-copy-btn"
                    aria-label="复制工作区路径"
                    title={copiedKey === 'path' ? '已复制' : '复制路径'}
                    onClick={() => void copyValue('path', project.workspacePath!)}
                  >
                    {copiedKey === 'path' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  </button>
                </dd>
              </>}
              {session.cloudSessionId && <>
                <dt>会话 ID</dt>
                <dd className="local-side-copy-row">
                  <span className="local-side-mono" title={session.cloudSessionId}>{shortSessionId(session.cloudSessionId)}</span>
                  <button
                    type="button"
                    className="icon-button local-copy-btn"
                    aria-label="复制会话 ID"
                    title={copiedKey === 'session' ? '已复制' : '复制会话 ID'}
                    onClick={() => void copyValue('session', session.cloudSessionId!)}
                  >
                    {copiedKey === 'session' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  </button>
                </dd>
              </>}
              {(turns.length > 0 || sessionUsage) && <>
                <dt>本会话统计</dt>
                <dd className="local-side-mono">
                  {[
                    turns.length > 0 ? `${turns.length} 轮` : '',
                    sessionStepCount > 0 ? `${sessionStepCount} 步` : '',
                    sessionUsage ? `${formatCompactTokens(sessionUsage.total)} tok` : '',
                  ].filter(Boolean).join(' · ')}
                </dd>
              </>}
            </dl>
          </div>
        )}
      </>}
    </div>

    {previewState && (
      <LocalArtifactPreview
        file={previewState.file}
        loading={previewState.loading}
        error={previewState.error}
        name={previewState.name}
        close={() => {
          setPreviewState(undefined);
          requestAnimationFrame(() => previewTriggerRef.current?.focus());
        }}
      />
    )}
  </aside>;
}
