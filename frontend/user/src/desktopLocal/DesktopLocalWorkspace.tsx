import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowUp, Camera, Check, ChevronDown, Clock, Copy, ExternalLink, FolderOpen, FolderPlus,
  Globe, PanelLeft, PanelRight, Plus, Shield, ShieldAlert, Square, SquarePen, X,
} from 'lucide-react';
import { WebSnapshotDialog } from '../WebSnapshotPreview';
import type { WebSource } from '../conversations';
import { AnswerMarkdown } from '../AnswerMarkdown';
import { ClarificationPanel } from '../ClarificationPanel';
import { safeExternalLink } from '../links';
import { readSkillCommand } from '../skillCommand';
import { ConfirmDialog } from '../ConfirmDialog';
import { keepDrawerFocus } from '../drawerFocus';
import { SidebarResize, useSidebarWidths } from '../SidebarResize';
import {
  formatWebSourceHost, isPlainPrimaryClick, primaryExternalModifierLabel, stripSnapshotFragment,
  webSourceCaptureLabel,
} from '../webSourceFormat';
import { LocalDetailsSidebar } from './LocalDetailsSidebar';
import { LocalMCPConfirmations } from './LocalMCPConfirmations';
import { LocalTurnProcess } from './LocalTurnProcess';
import { LocalTurnApprovals, LocalTurnFiles } from './LocalTurnFiles';
import { LocalEditorDialog } from './LocalEditorDialog';
import { LocalProjectSidebar, type LocalEditor, type OpenEditor } from './LocalProjectSidebar';
import { listTraceAttempts } from './localTraceModel';
import {
  collectSessionArtifacts, collectSessionWebSources, collectTurnWebSources, deriveSessionTitle, formatClockTime,
  formatCompactTokens, formatEffortLabel, shortSessionId, summarizeExecutionsUsage, workspaceShortLabel,
} from './localUiHelpers';
import type {
  BrowserAddressZone, BrowserPendingTakeover, DesktopLocalBridge, LocalAction, LocalBrowserCapturedContext,
  LocalBrowserPageContext, LocalClarificationAnswer, LocalExecution, LocalModelCatalog, LocalModelProgress,
  LocalResult, LocalTurn, LocalView, LocalWebSource, WorkspaceStatus,
} from './contract';
import './local.css';

declare global {
  interface Window {
    personalAgentLocal?: DesktopLocalBridge;
  }
}

const narrowWindow = window.matchMedia('(max-width: 920px)');
const pathStatusText: Record<WorkspaceStatus | 'checking', string> = {
  unbound: '未绑定工作区',
  ready: '工作区就绪',
  missing: '目录不存在或已移动',
  'not-directory': '该路径已不是一个目录',
  'permission-denied': '系统拒绝访问该目录',
  unavailable: '当前无法访问该目录',
  checking: '正在检查工作区…',
};

const attachedZoneLabel: Record<BrowserAddressZone, string> = {
  public: '网页',
  loopback: '本机',
  private: '内网',
};

type AttachedBrowserDraft = {
  page: LocalBrowserPageContext;
  screenshot?: LocalBrowserCapturedContext['screenshot'];
  includeScreenshot: boolean;
};

type Confirmation = {
  action: LocalAction;
  title: string;
  message: string;
  label: string;
  trigger: HTMLElement;
};

function localDebugToolsEnabled() {
  try {
    return new URLSearchParams(window.location.search).get('debugTools') === '1'
      || localStorage.getItem('desktop-local-debug-tools') === '1';
  } catch {
    return false;
  }
}

function closePopover(el: HTMLElement | null) {
  if (!el) return;
  try {
    el.hidePopover?.();
  } catch {
    // Ignore when already closed or unsupported.
  }
}

export default function DesktopLocalWorkspace() {
  const bridge = window.personalAgentLocal;
  const [view, setView] = useState<LocalView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [editor, setEditor] = useState<LocalEditor>();
  const [confirm, setConfirm] = useState<Confirmation>();
  const [copiedKey, setCopiedKey] = useState('');
  const [highlightedTurnId, setHighlightedTurnId] = useState('');
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const copyTimer = useRef<number>(0);
  const highlightTimer = useRef<number>(0);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const editorTrigger = useRef<HTMLButtonElement>(null);
  const wsTriggerRef = useRef<HTMLButtonElement>(null);
  const wsPopoverRef = useRef<HTMLDivElement>(null);
  const toolsPopoverRef = useRef<HTMLDivElement>(null);
  const permPopoverRef = useRef<HTMLDivElement>(null);
  const modelPopoverRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const wsPopoverId = `${baseId}-ws-popover`;
  const toolsPopoverId = `${baseId}-tools-popover`;
  const permPopoverId = `${baseId}-perm-popover`;
  const modelPopoverId = `${baseId}-model-popover`;

  const operationPending = useRef(false);
  const project = view?.projects.find(({ id }) => id === view.projectId);
  const session = project?.sessions.find(({ id }) => id === view?.sessionId);
  const { executions, refresh: refreshExecutions, error: executionError } = useExecutions(bridge, session?.id);
  const byTurn = useMemo(() => {
    const map = new Map<string, LocalExecution[]>();
    for (const execution of executions) {
      const list = map.get(execution.turnId);
      if (list) list.push(execution);
      else map.set(execution.turnId, [execution]);
    }
    return map;
  }, [executions]);

  const pendingApprovalList = useMemo(
    () => executions.filter(({ state, command }) => state === 'pending' && !command),
    [executions],
  );
  const pendingApprovals = pendingApprovalList.length;
  const sessionArtifacts = useMemo(
    () => collectSessionArtifacts(view?.turns ?? [], byTurn),
    [view?.turns, byTurn],
  );
  const sessionWebSources = useMemo(
    () => collectSessionWebSources(view?.turns ?? [], byTurn),
    [view?.turns, byTurn],
  );
  const rightBadgeCount = sessionArtifacts.length + sessionWebSources.length;
  const sessionUsage = useMemo(() => summarizeExecutionsUsage(executions), [executions]);
  const sessionStepCount = useMemo(() => {
    let total = 0;
    for (const turn of view?.turns ?? []) {
      const attempts = listTraceAttempts(turn, byTurn.get(turn.id) ?? []);
      total += attempts.reduce((sum, attempt) => sum + attempt.visibleSteps.length, 0);
    }
    return total;
  }, [view?.turns, byTurn]);

  const [narrow, setNarrow] = useState(narrowWindow.matches);
  const [sidebarOpen, setSidebarOpen] = useState(!narrowWindow.matches);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const leftDrawer = narrow && sidebarOpen;
  const rightDrawer = narrow && detailsOpen;
  const anyDrawer = leftDrawer || rightDrawer;
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const sidebarClose = useRef<HTMLButtonElement>(null);
  const detailsToggle = useRef<HTMLButtonElement>(null);
  const detailsClose = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const messageScroll = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [focusTarget, setFocusTarget] = useState<(() => HTMLElement | null | undefined)>();
  const [pathRevision, setPathRevision] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = session ? drafts[session.id] ?? '' : '';
  const [attachedPages, setAttachedPages] = useState<Record<string, AttachedBrowserDraft | undefined>>({});
  const attachedPage = session ? attachedPages[session.id] : undefined;
  const pendingTurn = useRef<{ sessionId: string; content: string; turnId: string; attemptId: string; modelId: string }>(null);
  const [partial, setPartial] = useState<Record<string, LocalModelProgress>>({});
  const [modelId, setModelId] = useState(() => localStorage.getItem('desktop-local-model') ?? '');
  const [skillId, setSkillId] = useState('');
  const [mcpMode, setMCPMode] = useState<'auto' | 'manual' | 'off'>('auto');
  const [mcpConnectionIds, setMCPConnectionIds] = useState<string[]>([]);
  const [thinkingMode, setThinkingMode] = useState('default');
  const [thinkingEffort, setThinkingEffort] = useState('');
  const [catalog, setCatalog] = useState<LocalModelCatalog>();
  const [catalogError, setCatalogError] = useState('');
  const [catalogRevision, refreshCatalog] = useState(0);
  const [stoppingTurnId, setStoppingTurnId] = useState('');
  const [clarificationTarget, setClarificationTarget] = useState<string>();
  const [webPreview, setWebPreview] = useState<{ sessionId: string; turnId: string; source: WebSource; trigger: HTMLButtonElement }>();
  const loadWebPreview = useCallback(async (signal: AbortSignal) => {
    if (!bridge || !webPreview?.source.snapshotId) throw new Error('网页快照不可用');
    const result = await bridge.browserSnapshot({ sessionId: webPreview.sessionId, turnId: webPreview.turnId,
      snapshotId: webPreview.source.snapshotId });
    signal.throwIfAborted();
    if (!result.ok) throw new Error(result.message);
    return result.value;
  }, [bridge, webPreview]);
  const loadWebPreviewScreenshot = useCallback(async (signal: AbortSignal) => {
    if (!bridge?.browserSnapshotImage || !webPreview?.source.snapshotId) return null;
    const result = await bridge.browserSnapshotImage({
      sessionId: webPreview.sessionId,
      turnId: webPreview.turnId,
      snapshotId: webPreview.source.snapshotId,
    });
    signal.throwIfAborted();
    return result.ok ? result.value : null;
  }, [bridge, webPreview]);
  useEffect(() => {
    setWebPreview(undefined);
  }, [session?.id]);
  const debugTools = localDebugToolsEnabled();
  const activeTurn = view?.turns.find((turn) =>
    turn.modelRun?.status === 'running' ||
    (byTurn.get(turn.id) ?? []).some(({ state }) => ['started', 'running', 'pending', 'allowed', 'stopping'].includes(state)),
  );
  const active = Boolean(activeTurn);
  const answeredClarifications = new Set(
    (view?.turns ?? []).flatMap((turn) => turn.modelRun?.clarificationReplyTo ? [turn.modelRun.clarificationReplyTo] : []),
  );
  const latestClarificationTurn = [...(view?.turns ?? [])].reverse().find((turn) =>
    turn.modelRun?.status === 'succeeded' && turn.modelRun.remoteTurnId &&
    turn.modelRun.clarification?.questions?.length && !answeredClarifications.has(turn.modelRun.remoteTurnId),
  );
  const activeClarificationId = clarificationTarget && latestClarificationTurn?.modelRun?.remoteTurnId === clarificationTarget
    ? clarificationTarget : undefined;
  const currentModel = catalog?.models.find(({ id }) => id === modelId) ?? catalog?.models[0];
  const chosenModel = currentModel?.id ?? '';
  const mode = currentModel?.thinking?.modes?.includes(thinkingMode) ? thinkingMode : 'default';
  const efforts = (currentModel?.thinking?.efforts ?? []).filter(value => mode !== 'enabled' || value !== 'none');
  const effort = efforts.includes(thinkingEffort) ? thinkingEffort : '';
  const hasThinkingConfig = Boolean(currentModel?.thinking?.modes?.length || efforts.length);
  const thinkingBadgeLabel = mode === 'disabled' ? '不思考'
    : effort ? formatEffortLabel(effort)
      : mode === 'enabled' ? '思考'
        : '默认';
  const enabledMCP = useMemo(() => (catalog?.mcp ?? []).filter((item) => item.enabled), [catalog?.mcp]);
  const hasToolOptions = Boolean(chosenModel && ((catalog?.skills.length ?? 0) > 0 || enabledMCP.length > 0));
  const activeSkillName = catalog?.skills.find((item) => item.id === skillId)?.name;

  const [browserWideMode, setBrowserWideMode] = useState(false);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [browserOpenRequest, setBrowserOpenRequest] = useState<{ url: string; nonce: number }>();
  const [browserRevealNonce, setBrowserRevealNonce] = useState(0);
  const [activeTakeover, setActiveTakeover] = useState<BrowserPendingTakeover>();
  const lastAutoOpenedTakeoverRef = useRef('');
  const domOverlayOpen = useDomOverlayOcclusion();
  const interactiveBrowserSupported = Boolean(bridge?.browserNavigate && bridge?.browserSyncLayout);
  const canAttachBrowserPage = Boolean(catalog?.localBrowserContext);
  const modelOrServerVision = Boolean(currentModel?.vision || catalog?.visionAvailable);
  const canAttachBrowserScreenshot = Boolean(canAttachBrowserPage && catalog?.localImageAttachments && modelOrServerVision);
  const screenshotDisabledReason = !catalog?.localImageAttachments
    ? '当前服务器版本暂不支持本地模式附带网页截图'
    : !modelOrServerVision
      ? '当前模型不支持视觉且服务端未配置视觉模型，可仅发送正文与控制台报错'
      : undefined;
  const openUrlInSidebarBrowser = useCallback((rawUrl: string) => {
    if (!interactiveBrowserSupported) return;
    const cleanUrl = stripSnapshotFragment(safeExternalLink(rawUrl));
    if (!cleanUrl) return;
    if (narrow) setSidebarOpen(false);
    setDetailsOpen(true);
    setBrowserOpenRequest((prev) => ({ url: cleanUrl, nonce: (prev?.nonce ?? 0) + 1 }));
  }, [interactiveBrowserSupported, narrow]);
  const revealLiveBrowser = useCallback(() => {
    if (!interactiveBrowserSupported) return;
    if (narrow) setSidebarOpen(false);
    setDetailsOpen(true);
    setBrowserRevealNonce((prev) => prev + 1);
  }, [interactiveBrowserSupported, narrow]);
  useEffect(() => {
    if (!activeTakeover || activeTakeover.sessionId !== session?.id) return;
    if (activeTakeover.callId === lastAutoOpenedTakeoverRef.current) return;
    lastAutoOpenedTakeoverRef.current = activeTakeover.callId;
    revealLiveBrowser();
  }, [activeTakeover, session?.id, revealLiveBrowser]);
  const handleAttachCapturedPage = useCallback((captured: LocalBrowserCapturedContext, includeScreenshot: boolean) => {
    if (!session) return;
    setAttachedPages((current) => ({
      ...current,
      [session.id]: {
        page: captured.page,
        screenshot: captured.screenshot,
        includeScreenshot: Boolean(includeScreenshot && captured.screenshot),
      },
    }));
    if (narrow) setDetailsOpen(false);
    requestAnimationFrame(() => composer.current?.focus());
  }, [session, narrow]);
  const openInAppBrowser = interactiveBrowserSupported ? openUrlInSidebarBrowser : undefined;
  const refreshPending = useRef(false);
  const turnRequest = useRef(0);
  const widths = useSidebarWidths({ wideRight: browserWideMode });
  const workspaceStatus = useWorkspaceStatus(bridge, project?.id, project?.workspacePath, pathRevision);
  const workspaceHasIssue = Boolean(project?.workspacePath && workspaceStatus !== 'ready' && workspaceStatus !== 'checking');
  const failedQuote = view?.turns.filter(({ modelRun }) => modelRun?.code === 'BILLING_PRICE_CHANGED' ||
    modelRun?.code === 'MODEL_NOT_FOUND').at(-1)?.modelRun?.id;

  useEffect(() => {
    if (failedQuote) refreshCatalog(revision => revision + 1);
  }, [failedQuote]);

  useEffect(() => {
    setEditingTitle(false);
    setShowScrollBottom(false);
  }, [session?.id]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
  }, []);

  const run = useCallback(async (work: () => Promise<LocalResult<LocalView | null>>, modal = false) => {
    if (operationPending.current) return false;
    operationPending.current = true;
    setBusy(true);
    const setFailure = modal ? setDialogError : setError;
    setFailure('');
    try {
      const result = await work();
      if (result.ok) {
        if (result.value) setView(result.value);
        return true;
      }
      setFailure(result.message);
    } catch {
      setFailure('无法连接桌面本地服务，请重试。');
    } finally {
      operationPending.current = false;
      setBusy(false);
    }
    return false;
  }, []);

  const load = useCallback(() => {
    if (bridge) void run(() => bridge.load());
  }, [bridge, run]);

  useEffect(() => {
    if (!bridge || !session?.id) return;
    let stale = false;
    setCatalogError('');
    void bridge.modelCatalog().then((result) => {
      if (stale) return;
      if (result.ok) setCatalog(result.value);
      else {
        setCatalog(undefined);
        setCatalogError(result.message);
      }
    }).catch(() => {
      if (stale) return;
      setCatalog(undefined);
      setCatalogError('无法读取模型目录。');
    });
    return () => { stale = true; };
  }, [bridge, Boolean(session?.id), catalogRevision]);

  const refreshTurns = useCallback(async () => {
    if (!bridge) return;
    if (operationPending.current) {
      refreshPending.current = true;
      return;
    }
    refreshPending.current = false;
    const request = ++turnRequest.current;
    const result = await bridge.load();
    if (request !== turnRequest.current) return;
    if (result.ok && !operationPending.current) {
      setView((current) => current && current.sessionId === result.value.sessionId
        ? { ...current, turns: result.value.turns } : current);
    } else if (operationPending.current) refreshPending.current = true;
  }, [bridge]);

  useEffect(() => {
    if (!bridge) return;
    const unsubscribeProgress = bridge.onModelProgress((event) => setPartial(current => ({ ...current, [event.sessionId]: event })));
    const unsubscribeChange = bridge.onModelChange(() => {
      void refreshTurns().catch(() => setError('无法刷新本轮状态。'));
    });
    return () => { unsubscribeProgress(); unsubscribeChange(); };
  }, [bridge, refreshTurns]);

  useEffect(() => {
    if (!busy && refreshPending.current) void refreshTurns().catch(() => setError('无法刷新本轮状态。'));
  }, [busy, refreshTurns]);

  useEffect(load, [load]);
  useEffect(() => {
    const change = () => {
      setNarrow(narrowWindow.matches);
      setSidebarOpen(!narrowWindow.matches);
      if (narrowWindow.matches) setDetailsOpen(false);
    };
    narrowWindow.addEventListener('change', change);
    return () => narrowWindow.removeEventListener('change', change);
  }, []);
  useLayoutEffect(() => {
    if (leftDrawer) sidebarClose.current?.focus();
  }, [leftDrawer]);
  useLayoutEffect(() => {
    if (rightDrawer) detailsClose.current?.focus();
  }, [rightDrawer]);
  useLayoutEffect(() => {
    if (busy || !focusTarget) return;
    focusTarget()?.focus();
    setFocusTarget(undefined);
  }, [busy, focusTarget]);

  function restoreFocus(target: () => HTMLElement | null | undefined) {
    setFocusTarget(() => target);
  }

  const lastTurn = view?.turns.at(-1)?.id;
  useLayoutEffect(() => {
    const scroll = messageScroll.current;
    if (scroll) {
      scroll.scrollTop = scroll.scrollHeight;
      setShowScrollBottom(false);
    }
    followOutput.current = true;
  }, [session?.id, lastTurn]);
  const currentProgress = session ? partial[session.id] : undefined;
  const partialText = currentProgress?.text;
  useLayoutEffect(() => {
    const scroll = messageScroll.current;
    if (scroll && followOutput.current && !document.activeElement?.closest('.local-turn-process')) {
      scroll.scrollTop = scroll.scrollHeight;
    }
  }, [partialText]);

  function update(action: LocalAction, modal = false) {
    if (!bridge) return Promise.resolve(false);
    return run(() => bridge.update(action), modal);
  }

  function toggleLeftSidebar() {
    setSidebarOpen((open) => {
      const next = !open;
      if (next && narrow) setDetailsOpen(false);
      return next;
    });
  }

  function closeSidebar() {
    setSidebarOpen(false);
    restoreFocus(() => sidebarToggle.current);
  }

  function toggleDetailsSidebar() {
    setDetailsOpen((open) => {
      const next = !open;
      if (next && narrow) setSidebarOpen(false);
      return next;
    });
  }

  function closeDetails() {
    setDetailsOpen(false);
    restoreFocus(() => detailsToggle.current);
  }

  function focusSession() {
    if (narrow) setSidebarOpen(false);
    restoreFocus(() => composer.current || main.current);
  }

  async function createSession(projectId: string) {
    if (await update({ type: 'create-session', id: crypto.randomUUID(), projectId, title: '新会话' })) focusSession();
  }

  async function selectSession(id: string) {
    if (await update({ type: 'select-session', id })) focusSession();
  }

  const openEditor: OpenEditor = (target, trigger) => {
    editorTrigger.current = trigger;
    setDialogError('');
    setEditor(target);
  };

  function closeEditor() {
    setEditor(undefined);
    setDialogError('');
    restoreFocus(() => {
      const trigger = editorTrigger.current;
      return trigger?.isConnected ? trigger : document.getElementById('local-add-workspace');
    });
  }

  function askArchive() {
    if (!editor) return;
    const isSession = editor.type === 'manage-session';
    setDialogError('');
    setConfirm({
      action: { type: isSession ? 'archive-session' : 'archive-project', id: editor.id },
      title: isSession ? '归档会话' : '归档工作区',
      message: isSession ? `归档「${editor.title}」并保留消息历史。可从「已归档」恢复。`
        : `归档「${editor.name}」及其会话，保留目录与文件。可从「已归档」恢复，或再次打开该目录自动恢复。`,
      label: '归档',
      trigger: document.activeElement as HTMLElement,
    });
  }

  function cancelConfirmation() {
    const trigger = confirm?.trigger;
    setConfirm(undefined);
    setDialogError('');
    restoreFocus(() => trigger);
  }

  async function acceptConfirmation() {
    if (!confirm || !await update(confirm.action, true)) return;
    setConfirm(undefined);
    setDialogError('');
    if (editor) closeEditor();
    else restoreFocus(() => wsTriggerRef.current ?? document.getElementById('local-pick-workspace'));
  }

  async function openWorkspaceFolder(trigger: HTMLElement | null) {
    if (!bridge?.openWorkspace || operationPending.current) return;
    let opened = false;
    const ok = await run(async () => {
      const result = await bridge.openWorkspace!();
      if (result.ok && result.value) opened = true;
      return result;
    });
    if (ok && opened) {
      setPathRevision((revision) => revision + 1);
      focusSession();
    } else {
      restoreFocus(() => (trigger?.isConnected ? trigger : document.getElementById('local-add-workspace')));
    }
  }

  async function pickWorkspace(trigger: HTMLElement | null) {
    if (!project || !bridge || operationPending.current) return;
    await run(() => bridge.pickWorkspace(project.id));
    setPathRevision((revision) => revision + 1);
    restoreFocus(() => (trigger?.isConnected ? trigger : wsTriggerRef.current));
  }

  async function revealWorkspaceFolder() {
    if (!project || !bridge?.workspaceReveal) return;
    await bridge.workspaceReveal({ projectId: project.id, path: '.' }).catch(() => {});
  }

  async function copyText(key: string, text: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedKey(''), 1500);
    } catch {
      setError('无法复制到剪贴板，请手动选中复制。');
    }
  }

  function startInlineRename() {
    if (!session || busy) return;
    setTitleDraft(session.title);
    setEditingTitle(true);
  }

  async function commitInlineRename() {
    if (!editingTitle || !session) return;
    const nextTitle = titleDraft.trim();
    setEditingTitle(false);
    if (!nextTitle || nextTitle === session.title) return;
    await update({ type: 'rename-session', id: session.id, title: nextTitle });
  }

  function locateTurn(turnId: string) {
    if (rightDrawer) setDetailsOpen(false);
    requestAnimationFrame(() => {
      const target = document.getElementById('local-turn-' + turnId);
      if (!target) return;
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setHighlightedTurnId(turnId);
      if (highlightTimer.current) window.clearTimeout(highlightTimer.current);
      highlightTimer.current = window.setTimeout(() => setHighlightedTurnId(''), 1600);
    });
  }

  function insertReference(relativePath: string) {
    if (!session) return;
    const token = `@${relativePath} `;
    setDrafts((current) => {
      const existing = current[session.id] ?? '';
      const sep = existing && !/\s$/u.test(existing) ? ' ' : '';
      return { ...current, [session.id]: existing + sep + token };
    });
    if (rightDrawer) setDetailsOpen(false);
    requestAnimationFrame(() => {
      const el = composer.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }

  function scrollToBottom() {
    const scroll = messageScroll.current;
    if (!scroll) return;
    followOutput.current = true;
    scroll.scrollTo({ top: scroll.scrollHeight, behavior: 'smooth' });
    setShowScrollBottom(false);
  }

  function jumpToPendingApproval() {
    closePopover(permPopoverRef.current);
    const first = pendingApprovalList[0];
    if (!first) return;
    requestAnimationFrame(() => {
      const target = document.getElementById('local-approval-' + first.id);
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target?.focus();
    });
  }

  async function saveTurn(event: FormEvent) {
    event.preventDefault();
    if (!bridge || !session || !draft.trim() || operationPending.current || active) return;
    if (!chosenModel && !catalogError && catalog?.models.length !== 0) return;
    const command = readSkillCommand(draft, catalog?.skills ?? []);
    if (chosenModel && command && (!command.skill || !command.request.trim())) {
      setError('请选择已启用的技能并填写任务。');
      return;
    }
    const content = draft.trim();
    const targetSessionId = session.id;
    const shouldAutoTitle = session.title === '新会话' && (view?.turns.length ?? 0) === 0;
    const replyTurnId = activeClarificationId;
    const previous = pendingTurn.current;
    const pending = previous?.sessionId === session.id && previous.content === content && previous.modelId === chosenModel
      ? previous : { sessionId: session.id, content, modelId: chosenModel, turnId: crypto.randomUUID(), attemptId: crypto.randomUUID() };
    pendingTurn.current = pending;
    const sendAttached = !replyTurnId ? attachedPage : undefined;
    const sendScreenshot = sendAttached?.includeScreenshot && sendAttached.screenshot && canAttachBrowserScreenshot
      ? { mime: sendAttached.screenshot.mime, bytes: sendAttached.screenshot.bytes, name: 'browser-viewport.jpg' }
      : undefined;
    const ok = chosenModel
      ? await run(() => bridge.startModel({
        id: pending.attemptId, turnId: pending.turnId, sessionId: session.id, content,
        modelId: chosenModel,
        ...(replyTurnId
          ? { clarificationReply: { turnId: replyTurnId } }
          : {
              skillId: command?.skill?.id ?? (skillId || undefined), mcpMode,
              mcpConnectionIds: mcpMode === 'manual' ? mcpConnectionIds : undefined,
              ...(sendAttached && { browserPage: sendAttached.page }),
              ...(sendScreenshot && { browserScreenshot: sendScreenshot }),
            }),
        billingQuoteVersion: currentModel?.billingQuote?.version,
        thinkingMode: mode !== 'default' ? mode : undefined, thinkingEffort: effort || undefined,
      }))
      : await update({ type: 'append-turn', id: pending.turnId, sessionId: session.id, content });
    if (ok) {
      pendingTurn.current = null;
      if (replyTurnId) setClarificationTarget(undefined);
      setDrafts((current) => ({ ...current, [targetSessionId]: current[targetSessionId] === draft ? '' : current[targetSessionId] }));
      if (sendAttached) {
        setAttachedPages((current) => ({ ...current, [targetSessionId]: undefined }));
      }
      if (shouldAutoTitle) {
        const autoTitle = deriveSessionTitle(content);
        if (autoTitle && autoTitle !== '新会话') {
          void bridge.update({ type: 'rename-session', id: targetSessionId, title: autoTitle }).then((renamed) => {
            if (renamed.ok) {
              setView((current) => current ? { ...current, projects: renamed.value.projects } : renamed.value);
            }
          }).catch(() => {});
        }
      }
    }
    restoreFocus(() => composer.current);
  }

  async function submitClarificationAnswers(turn: LocalTurn, answers: LocalClarificationAnswer[]): Promise<string | undefined> {
    if (!bridge || !session || !chosenModel || !turn.modelRun?.remoteTurnId || active) {
      return '当前无法提交补充信息，请稍后重试。';
    }
    const questions = turn.modelRun.clarification?.questions ?? [];
    const summary = answers.map((answer) => {
      const question = questions.find((q) => q.id === answer.questionId);
      const option = question?.options?.find((o) => o.id === answer.optionId);
      const val = answer.skipped ? '已跳过' : [option?.label ?? answer.optionId, answer.text].filter(Boolean).join(' · ');
      return question ? `${question.prompt}：${val}` : val;
    }).filter(Boolean).join('\n');
    const result = await bridge.startModel({
      id: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      sessionId: session.id,
      modelId: chosenModel,
      content: summary || '已提交补充信息',
      clarificationReply: { turnId: turn.modelRun.remoteTurnId, answers },
      billingQuoteVersion: currentModel?.billingQuote?.version,
      thinkingMode: mode !== 'default' ? mode : undefined,
      thinkingEffort: effort || undefined,
    });
    if (!result.ok) return result.message;
    setView(result.value);
    setClarificationTarget(undefined);
    return undefined;
  }

  async function retryModel(turn: LocalTurn) {
    if (!bridge || !session || !turn.modelRun || active) return;
    const { id: previousId, modelId: retryModelId } = turn.modelRun;
    await run(() => bridge.startModel({ sessionId: session.id, turnId: turn.id, modelId: retryModelId, previousId, id: crypto.randomUUID(),
      billingQuoteVersion: catalog?.models.find(model => model.id === retryModelId)?.billingQuote?.version }));
    restoreFocus(() => composer.current);
  }

  async function stopTurn(turnId: string) {
    if (!bridge || !session || stoppingTurnId) return;
    setStoppingTurnId(turnId);
    setError('');
    try {
      const answer = await bridge.cancelTurn({ sessionId: session.id, turnId });
      if (!answer.ok) setError(answer.message);
    } catch {
      setError('无法连接桌面本地服务，请重试。');
    } finally {
      setStoppingTurnId('');
      refreshExecutions();
      void refreshTurns();
    }
  }

  const wsShortName = project ? workspaceShortLabel(project.workspacePath, project.workspacePath ? project.name : '未绑定工作区') : '';
  const pickWorkspaceLabel = !project?.workspacePath
    ? '绑定目录'
    : workspaceStatus === 'ready' || workspaceStatus === 'checking' ? '更换目录' : '重新定位';

  return <div
    className="workspace desktop-local"
    data-history-open={sidebarOpen}
    data-details-open={detailsOpen}
    style={{ '--left-width': widths.left + 'px', '--right-width': widths.right + 'px' } as CSSProperties}
  >
    <header className="top local-top" inert={anyDrawer}>
      <button ref={sidebarToggle} className="icon-button history-toggle" type="button" aria-label="工作区与会话"
        aria-controls="conversation-history" aria-expanded={sidebarOpen} onClick={toggleLeftSidebar}>
        <PanelLeft size={18} />
      </button>

      {editingTitle && session ? (
        <input
          ref={titleInputRef}
          className="local-title-input"
          type="text"
          value={titleDraft}
          maxLength={80}
          aria-label="编辑会话标题"
          onChange={(event) => setTitleDraft(event.target.value)}
          onBlur={() => void commitInlineRename()}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void commitInlineRename();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              setEditingTitle(false);
            }
          }}
        />
      ) : session ? (
        <h1 className="local-top-title">
          <button
            type="button"
            className="local-title-btn"
            title={`${session.title}（点击重命名）`}
            disabled={busy}
            onClick={startInlineRename}
          >
            <span>{session.title}</span>
          </button>
        </h1>
      ) : (
        <h1 className="local-top-title" title={project?.name}>{project?.name ?? '本地模式'}</h1>
      )}

      {project && <>
        <button
          ref={wsTriggerRef}
          id="local-pick-workspace"
          type="button"
          className="local-ws-pill local-anchor-ws"
          data-warning={workspaceHasIssue || undefined}
          popoverTarget={wsPopoverId}
          title={project.workspacePath ? `${project.name} · ${project.workspacePath}` : '点击绑定本地工作区目录'}
        >
          {workspaceHasIssue ? (
            <AlertTriangle size={13} aria-hidden="true" />
          ) : (
            <span
              className="local-status-dot"
              data-tone={workspaceStatus === 'ready' ? 'success' : 'neutral'}
              aria-hidden="true"
            />
          )}
          <FolderOpen size={13} aria-hidden="true" />
          <span>{workspaceHasIssue ? pathStatusText[workspaceStatus] : wsShortName}</span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>

        <div
          ref={wsPopoverRef}
          id={wsPopoverId}
          popover="auto"
          className="local-popover local-popover-ws"
          data-placement="bottom-start"
        >
          <div className="local-popover-head">
            <div className="local-popover-identity">
              <strong title={project.name}>{project.name}</strong>
            </div>
            <span
              className="local-ws-status-tag"
              data-tone={workspaceHasIssue ? 'danger' : workspaceStatus === 'ready' ? 'success' : 'neutral'}
            >
              {pathStatusText[workspaceStatus]}
            </span>
          </div>

          {project.workspacePath ? (
            <div className="local-ws-path-box">
              <p className="local-ws-popover-path" title={project.workspacePath}>{project.workspacePath}</p>
              <button
                type="button"
                className="icon-button local-copy-btn"
                aria-label="复制工作区路径"
                title={copiedKey === 'ws-path' ? '已复制' : '复制路径'}
                onClick={() => void copyText('ws-path', project.workspacePath!)}
              >
                {copiedKey === 'ws-path' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              </button>
            </div>
          ) : (
            <p className="local-popover-note">绑定目录后，助手可直接读写该目录内的文件并运行沙箱命令。</p>
          )}

          {session?.cloudSessionId && (
            <div className="local-popover-kv">
              <span>会话 ID</span>
              <div className="local-popover-kv-val">
                <code title={session.cloudSessionId}>{shortSessionId(session.cloudSessionId)}</code>
                <button
                  type="button"
                  className="icon-button local-copy-btn"
                  aria-label="复制会话 ID"
                  title={copiedKey === 'ws-session' ? '已复制' : '复制完整会话 ID'}
                  onClick={() => void copyText('ws-session', session.cloudSessionId!)}
                >
                  {copiedKey === 'ws-session' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                </button>
              </div>
            </div>
          )}

          <div className="local-popover-actions">
            {project.workspacePath && workspaceStatus === 'ready' && bridge?.workspaceReveal && (
              <button
                type="button"
                className="local-popover-action-subtle"
                title="在访达中打开目录"
                onClick={() => {
                  closePopover(wsPopoverRef.current);
                  void revealWorkspaceFolder();
                }}
              >
                <ExternalLink size={13} aria-hidden="true" />
                <span>打开</span>
              </button>
            )}
            <button
              type="button"
              className="local-popover-action-primary"
              disabled={busy}
              onClick={() => {
                closePopover(wsPopoverRef.current);
                void pickWorkspace(wsTriggerRef.current);
              }}
            >
              {pickWorkspaceLabel}
            </button>
          </div>
        </div>
      </>}

      <div className="tools local-top-tools">
        {project && (
          <button
            ref={detailsToggle}
            type="button"
            className={rightBadgeCount > 0 && !detailsOpen ? 'icon-button local-details-toggle has-badge' : 'icon-button local-details-toggle'}
            aria-label="工作区文件、网页与大纲"
            aria-controls="conversation-sidebar"
            aria-expanded={detailsOpen}
            title="工作区文件、网页与大纲"
            onClick={toggleDetailsSidebar}
          >
            <PanelRight size={18} aria-hidden="true" />
            {rightBadgeCount > 0 && !detailsOpen && (
              <span className="local-details-badge" aria-label={`${rightBadgeCount} 项资料`}>{rightBadgeCount}</span>
            )}
          </button>
        )}
      </div>
    </header>

    <LocalProjectSidebar view={view} visible={sidebarOpen} drawer={leftDrawer} busy={busy} error={leftDrawer && view ? error : ''} run={update}
      restoreFocus={restoreFocus} edit={openEditor} openWorkspace={(trigger) => void openWorkspaceFolder(trigger)}
      createSession={(id) => void createSession(id)} selectSession={(id) => void selectSession(id)}
      close={closeSidebar} closeRef={sidebarClose} onKeyDown={(event) => {
        if (event.key === 'Escape' && leftDrawer && !event.defaultPrevented) closeSidebar();
        if (leftDrawer) keepDrawerFocus(event);
      }} />
    {!narrow && sidebarOpen && <SidebarResize side="left" width={widths.left} maximum={widths.limit('left')}
      change={(width) => widths.set('left', width)} onDraggingChange={setSidebarResizing} />}

    <LocalDetailsSidebar
      bridge={bridge}
      project={project}
      session={session}
      turns={view?.turns ?? []}
      byTurn={byTurn}
      artifacts={sessionArtifacts}
      webSources={sessionWebSources}
      workspaceStatus={workspaceStatus}
      sessionUsage={sessionUsage}
      sessionStepCount={sessionStepCount}
      hidden={!detailsOpen}
      drawer={rightDrawer}
      busy={busy}
      browserOccluded={Boolean(webPreview || editor || confirm || leftDrawer || sidebarResizing || domOverlayOpen)}
      browserOpenRequest={browserOpenRequest}
      browserRevealNonce={browserRevealNonce}
      canAttachPage={canAttachBrowserPage}
      canAttachScreenshot={canAttachBrowserScreenshot}
      screenshotDisabledReason={screenshotDisabledReason}
      busyTurn={busy || active}
      close={closeDetails}
      closeRef={detailsClose}
      pickWorkspace={(trigger) => void pickWorkspace(trigger)}
      editProject={(trigger) => {
        if (project) openEditor({ type: 'edit-project', id: project.id, name: project.name, instructions: project.instructions }, trigger);
      }}
      locateTurn={locateTurn}
      insertReference={insertReference}
      openWebSource={(turnId, source, trigger) => {
        if (session) setWebPreview({ sessionId: session.id, turnId, source, trigger });
      }}
      onAttachCapturedPage={handleAttachCapturedPage}
      onTakeoverChange={setActiveTakeover}
      onBrowserWideModeChange={setBrowserWideMode}
      onWidenSidebar={() => widths.set('right', Math.max(480, widths.right))}
    />
    {!narrow && detailsOpen && <SidebarResize side="right" width={widths.right} maximum={widths.limit('right')}
      change={(width) => widths.set('right', width)} onDraggingChange={setSidebarResizing} />}

    {anyDrawer && <button className="drawer-backdrop" type="button" tabIndex={-1} aria-hidden="true"
      onClick={() => { if (leftDrawer) closeSidebar(); else closeDetails(); }} />}

    <main id="workspace-main" ref={main} className="main" tabIndex={-1} inert={anyDrawer}>
      {error && (!leftDrawer || !view) && <p className="workspace-error error" role="alert">{error}</p>}
      {executionError && <div className="workspace-error error" role="alert">{executionError}
        <button type="button" onClick={refreshExecutions}>重试读取执行记录</button></div>}
      {!bridge ? <div className="empty-conversation"><p role="alert">无法连接桌面本地服务。请重新启动应用。</p></div>
        : !view ? <div className="empty-conversation">
          {error ? <button type="button" disabled={busy} onClick={load}>重试加载</button> : <p role="status">正在读取本地工作区…</p>}
        </div> : !project ? <div className="empty-conversation local-empty">
          <FolderOpen size={26} aria-hidden="true" />
          <h2>{view.projects.some((item) => !item.archived) ? '选择一个工作区' : '打开本地工作区'}</h2>
          <p className="muted">选择本机文件夹后即可直接读写目录文件并开始对话</p>
          <div className="local-empty-actions">
            {view.projects.some((item) => !item.archived) && !sidebarOpen &&
              <button type="button" onClick={() => setSidebarOpen(true)}>查看工作区</button>}
            <button type="button" className="primary" disabled={busy}
              onClick={(event) => void openWorkspaceFolder(event.currentTarget)}>
              <FolderPlus size={16} aria-hidden="true" />打开工作区
            </button>
          </div>
        </div> : !session ? <div className="empty-conversation local-empty">
          <SquarePen size={26} aria-hidden="true" />
          <h2>{project.sessions.some((item) => !item.archived) ? '选择或新建会话' : '这个工作区还没有活跃会话'}</h2>
          <button className="primary" type="button" disabled={busy} onClick={() => void createSession(project.id)}>新建会话</button>
        </div> : <>
          <div className="message-scroll-shell">
            <div
              className="message-scroll"
              ref={messageScroll}
              aria-label="本地会话历史"
              tabIndex={0}
              onScroll={({ currentTarget }) => {
                const distance = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop;
                followOutput.current = distance < 32;
                setShowScrollBottom(distance > 180);
              }}
            >
              <div className="messages">
                {!view.turns.length && (
                  <p className="muted local-empty-hint">
                    {project.workspacePath ? `开始在「${wsShortName}」中提问，或输入 / 调用技能` : '这个会话还没有消息'}
                  </p>
                )}
                {view.turns.map((turn) => {
                  const turnExecutions = byTurn.get(turn.id) ?? [];
                  const userMessages = turn.messages.filter(({ role }) => role === 'user');
                  const assistantMessages = turn.messages.filter(({ role }) => role === 'assistant');
                  const combinedReply = assistantMessages.map(({ content }) => content).join('\n\n');
                  const turnUsage = summarizeExecutionsUsage(turnExecutions);
                  const turnWebSources = collectTurnWebSources(turn, turnExecutions);
                  const turnTimestamp = turn.modelRun?.finishedAt ?? turn.createdAt;
                  const turnTime = formatClockTime(turnTimestamp);
                  const showReplyMeta = assistantMessages.length > 0 && turn.modelRun?.status !== 'running';

                  const openWebSource = (source: WebSource, trigger: HTMLButtonElement) =>
                    setWebPreview({ sessionId: session.id, turnId: turn.id, source, trigger });
                  return <section
                    key={turn.id}
                    id={'local-turn-' + turn.id}
                    className="local-turn"
                    data-highlighted={highlightedTurnId === turn.id || undefined}
                  >
                    {turn.workspacePath !== project.workspacePath && <p className="local-turn-workspace-note">
                      本轮工作区：{turn.workspacePath ?? '未绑定工作区'}
                    </p>}
                    {turn.modelRun?.attachedBrowserPage && (() => {
                      const page = turn.modelRun.attachedBrowserPage;
                      const pageHref = stripSnapshotFragment(safeExternalLink(page.url));
                      const pageHost = formatWebSourceHost(page.url) || page.url;
                      const label = page.title || pageHost;
                      const mod = primaryExternalModifierLabel();
                      const body = <>
                        <Globe size={12} aria-hidden="true" />
                        <span className="local-turn-page-title">{label}</span>
                        <span className="local-turn-page-tag">{attachedZoneLabel[page.zone]}</span>
                        {page.consoleErrorCount > 0 && (
                          <span className="local-turn-page-err">{page.consoleErrorCount} 报错</span>
                        )}
                        {page.hasScreenshot && <span className="local-turn-page-tag">含截图</span>}
                      </>;
                      return pageHref ? (
                        <a
                          className="local-turn-attached-page"
                          href={pageHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`本轮附带的侧栏网页：${page.url}（点击在侧栏打开，${mod}+点击在系统浏览器打开）`}
                          onClick={(event) => {
                            if (!openInAppBrowser || !isPlainPrimaryClick(event)) return;
                            event.preventDefault();
                            openInAppBrowser(pageHref);
                          }}
                        >
                          {body}
                        </a>
                      ) : <span className="local-turn-attached-page">{body}</span>;
                    })()}
                    {userMessages.map((message) => <article key={message.id} className="user" aria-label="你的消息">
                      <p>{message.content}</p>
                    </article>)}
                    {activeTakeover?.turnId === turn.id && activeTakeover.sessionId === session.id && (
                      <div className="local-browser-takeover-inline" role="status">
                        <Clock size={14} aria-hidden="true" />
                        <span>
                          {activeTakeover.reason === 'login_required'
                            ? '等待你在右侧内置浏览器完成登录后继续本轮'
                            : '等待你在右侧内置浏览器完成页面验证或加载后继续本轮'}
                        </span>
                        <button type="button" onClick={revealLiveBrowser}>打开右侧浏览器</button>
                      </div>
                    )}
                    <LocalTurnProcess bridge={bridge} turn={turn} records={turnExecutions} openWebSource={openWebSource} openUrlInBrowser={openInAppBrowser} />
                    <LocalTurnApprovals executions={turnExecutions} bridge={bridge} refresh={refreshExecutions} />
                    {turn.modelRun?.status === 'running' && <LocalMCPConfirmations bridge={bridge} sessionId={session.id} turnId={turn.id} />}
                    {assistantMessages.map((message) => <article key={message.id} className="assistant" aria-label="助手回复">
                      <AnswerMarkdown content={message.content} externalOnly webSources={turn.modelRun?.webSources} openSource={openWebSource} openInAppBrowser={openInAppBrowser} />
                    </article>)}
                    {turnWebSources.length > 0 && turn.modelRun?.status !== 'running' && (
                      <TurnWebSourcesStrip sources={turnWebSources} openWebSource={openWebSource} openUrlInBrowser={openInAppBrowser} />
                    )}
                    {showReplyMeta && (
                      <div className="local-reply-meta">
                        <button
                          type="button"
                          className="local-reply-action"
                          onClick={() => void copyText('reply-' + turn.id, combinedReply)}
                        >
                          {copiedKey === 'reply-' + turn.id ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                          <span>{copiedKey === 'reply-' + turn.id ? '已复制' : '复制'}</span>
                        </button>
                        {turnUsage && <>
                          <span className="local-meta-dot" aria-hidden="true">·</span>
                          <span className="local-meta-usage">用量 {formatCompactTokens(turnUsage.total)} tok</span>
                        </>}
                        {turnTime && <>
                          <span className="local-meta-dot" aria-hidden="true">·</span>
                          <time dateTime={turnTimestamp}>{turnTime}</time>
                        </>}
                      </div>
                    )}
                    {turn.modelRun?.clarification?.questions?.length ? <>
                      <ul className="local-clarification-list">
                        {turn.modelRun.clarification.questions.map((question) => (
                          <li key={question.id}>{question.prompt}</li>
                        ))}
                      </ul>
                      {latestClarificationTurn?.id === turn.id && turn.modelRun.remoteTurnId && (
                        <ClarificationPanel
                          turnId={turn.modelRun.remoteTurnId}
                          request={turn.modelRun.clarification}
                          autoOpen={false}
                          available={!busy && !active && Boolean(chosenModel)}
                          typing={activeClarificationId === turn.modelRun.remoteTurnId}
                          onType={() => {
                            setClarificationTarget(turn.modelRun!.remoteTurnId);
                            requestAnimationFrame(() => composer.current?.focus());
                          }}
                          stopTyping={() => setClarificationTarget(undefined)}
                          onAnswer={(answers) => submitClarificationAnswers(turn, answers)}
                        />
                      )}
                    </> : null}
                    {turn.modelRun?.status === 'running' && currentProgress?.attemptId === turn.modelRun.id && currentProgress.text &&
                      <article className="assistant" aria-label="助手正在回复">
                        <AnswerMarkdown content={currentProgress.text} externalOnly highlightCode={false} openInAppBrowser={openInAppBrowser} />
                      </article>}
                    {turn.modelRun?.message && <div className="local-model-result">
                      <p className="muted" role="status">{turn.modelRun.message}</p>
                      {!turn.cancelled && ['failed', 'interrupted'].includes(turn.modelRun.status) &&
                        <button type="button" disabled={busy || active} onClick={() => void retryModel(turn)}>继续本轮</button>}
                    </div>}
                    {debugTools && <LocalTurnFiles bridge={bridge} sessionId={session.id} turn={turn}
                      executions={turnExecutions} refresh={refreshExecutions} />}
                  </section>;
                })}
              </div>
            </div>
            {showScrollBottom && (
              <button
                type="button"
                className="icon-button scroll-bottom-button"
                aria-label="回到底部"
                title="回到底部"
                onClick={scrollToBottom}
              >
                <ArrowDown size={18} aria-hidden="true" />
              </button>
            )}
          </div>

          <form className="composer-area local-composer-area" onSubmit={(event) => void saveTurn(event)}>
            <div className="composer local-composer">
              {attachedPage && (
                <div className="local-composer-page-chip" role="region" aria-label="已附带的侧栏网页">
                  {attachedPage.screenshot && (
                    <img
                      className={attachedPage.includeScreenshot ? 'local-composer-page-thumb' : 'local-composer-page-thumb is-off'}
                      src={attachedPage.screenshot.thumbnailDataUrl}
                      alt="网页视口截图缩略图"
                    />
                  )}
                  <div className="local-composer-page-meta">
                    <div className="local-composer-page-head">
                      <Globe size={12} aria-hidden="true" />
                      <strong title={attachedPage.page.title || attachedPage.page.url}>
                        {attachedPage.page.title || formatWebSourceHost(attachedPage.page.url) || attachedPage.page.url}
                      </strong>
                      <span className="local-composer-page-tag">{attachedZoneLabel[attachedPage.page.zone]}</span>
                      {attachedPage.page.consoleErrors.some((e) => e.level === 'error') && (
                        <span className="local-composer-page-err">
                          {attachedPage.page.consoleErrors.filter((e) => e.level === 'error').length} 报错
                        </span>
                      )}
                    </div>
                    <span className="local-composer-page-url" title={attachedPage.page.url}>{attachedPage.page.url}</span>
                  </div>
                  <div className="local-composer-page-actions">
                    {attachedPage.screenshot && (
                      <button
                        type="button"
                        className="local-composer-page-toggle"
                        aria-pressed={attachedPage.includeScreenshot && canAttachBrowserScreenshot}
                        disabled={busy || active || (!attachedPage.includeScreenshot && !canAttachBrowserScreenshot)}
                        title={!canAttachBrowserScreenshot && !attachedPage.includeScreenshot ? screenshotDisabledReason : '切换是否随本轮发送截图'}
                        onClick={() => setAttachedPages((current) => {
                          const prev = current[session.id];
                          if (!prev) return current;
                          return { ...current, [session.id]: { ...prev, includeScreenshot: !prev.includeScreenshot } };
                        })}
                      >
                        <Camera size={12} aria-hidden="true" />
                        <span>{attachedPage.includeScreenshot && canAttachBrowserScreenshot ? '含截图' : '仅文字'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-button local-composer-page-remove"
                      aria-label="移除附带的网页"
                      title="移除附带的网页"
                      disabled={busy || active}
                      onClick={() => {
                        setAttachedPages((current) => ({ ...current, [session.id]: undefined }));
                        requestAnimationFrame(() => composer.current?.focus());
                      }}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              )}
              <textarea ref={composer} value={draft} maxLength={100000} aria-label="本地会话消息"
                placeholder={attachedPage ? '针对已附带的网页提问或排查报错…' : '输入消息，/ 调用技能…'}
                onChange={(event) => {
                  const content = event.target.value;
                  setDrafts((current) => ({ ...current, [session.id]: content }));
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }} />

              <div className="local-composer-bar">
                <div className="local-composer-left">
                  {hasToolOptions && <>
                    <button
                      type="button"
                      className="local-composer-plus local-anchor-tools"
                      popoverTarget={toolsPopoverId}
                      aria-label="Skill 与 MCP 设置"
                      title="Skill 与 MCP 设置"
                      disabled={busy || active}
                    >
                      <Plus size={15} aria-hidden="true" />
                    </button>

                    <div
                      ref={toolsPopoverRef}
                      id={toolsPopoverId}
                      popover="auto"
                      className="local-popover local-popover-tools"
                      data-placement="top-start"
                    >
                      {Boolean(catalog?.skills.length) && (
                        <div className="local-popover-section">
                          <p className="local-popover-label">Skill</p>
                          <div className="local-option-grid">
                            <button
                              type="button"
                              className="local-option-btn"
                              aria-pressed={skillId === ''}
                              disabled={busy || active}
                              onClick={() => setSkillId('')}
                            >
                              自动
                            </button>
                            {catalog?.skills.map((skill) => (
                              <button
                                key={skill.id}
                                type="button"
                                className="local-option-btn"
                                aria-pressed={skillId === skill.id}
                                disabled={busy || active}
                                title={skill.description || skill.name}
                                onClick={() => setSkillId(skill.id)}
                              >
                                {skill.name}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {enabledMCP.length > 0 && (
                        <div className="local-popover-section">
                          <p className="local-popover-label">MCP 工具</p>
                          <div className="local-segment-group" role="group" aria-label="MCP 模式">
                            {([
                              ['auto', '自动匹配'],
                              ['manual', '手动选择'],
                              ['off', '本轮关闭'],
                            ] as const).map(([value, label]) => (
                              <button
                                key={value}
                                type="button"
                                className="local-segment-btn"
                                aria-pressed={mcpMode === value}
                                disabled={busy || active}
                                onClick={() => setMCPMode(value)}
                              >
                                {label}
                              </button>
                            ))}
                          </div>
                          {mcpMode === 'manual' && (
                            <div className="local-mcp-checklist">
                              {enabledMCP.map(({ id, name }) => (
                                <label key={id} className="local-mcp-check">
                                  <input
                                    type="checkbox"
                                    checked={mcpConnectionIds.includes(id)}
                                    disabled={busy || active || (mcpConnectionIds.length >= 3 && !mcpConnectionIds.includes(id))}
                                    onChange={(event) => setMCPConnectionIds((current) =>
                                      event.target.checked ? [...current, id] : current.filter((value) => value !== id),
                                    )}
                                  />
                                  <span>{name}</span>
                                </label>
                              ))}
                              <p className="local-popover-note">最多同时选择 3 个 MCP 连接。</p>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </>}

                  {activeSkillName && (
                    <span className="local-tool-chip">
                      <span>Skill: {activeSkillName}</span>
                      <button
                        type="button"
                        aria-label="重置 Skill 为自动"
                        disabled={busy || active}
                        onClick={() => setSkillId('')}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </span>
                  )}

                  {mcpMode !== 'auto' && enabledMCP.length > 0 && (
                    <span className="local-tool-chip">
                      <span>{mcpMode === 'off' ? 'MCP: 关闭' : `MCP: 手动（${mcpConnectionIds.length}）`}</span>
                      <button
                        type="button"
                        aria-label="重置 MCP 为自动匹配"
                        disabled={busy || active}
                        onClick={() => setMCPMode('auto')}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </span>
                  )}

                  <button
                    type="button"
                    className="local-composer-pill local-anchor-perm"
                    data-pending={pendingApprovals > 0 || undefined}
                    popoverTarget={permPopoverId}
                    title="查看本机文件权限策略"
                  >
                    {pendingApprovals > 0 ? <ShieldAlert size={13} aria-hidden="true" /> : <Shield size={13} aria-hidden="true" />}
                    <span>{pendingApprovals > 0 ? `${pendingApprovals} 项待审批` : '默认权限'}</span>
                  </button>

                  <div
                    ref={permPopoverRef}
                    id={permPopoverId}
                    popover="auto"
                    className="local-popover local-popover-perm"
                    data-placement="top-start"
                  >
                    <p className="local-popover-title">默认权限说明</p>
                    <p className="local-popover-note">
                      可直接读取文件及修改当前工作区内文件；写入工作区外或删除文件会弹出单次审批。
                    </p>
                    {pendingApprovals > 0 ? (
                      <div className="local-perm-pending">
                        <span>当前有 {pendingApprovals} 项操作等待审批</span>
                        <button type="button" onClick={jumpToPendingApproval}>查看待审批</button>
                      </div>
                    ) : (
                      <p className="local-perm-ok">当前无待审批操作</p>
                    )}
                  </div>
                </div>

                <div className="local-composer-right">
                  {catalog?.models.length ? <>
                    <button
                      type="button"
                      className="local-composer-pill local-model-trigger local-anchor-model"
                      popoverTarget={modelPopoverId}
                      disabled={busy || active}
                      title={currentModel ? `${currentModel.name} · ${currentModel.providerName}` : '选择模型'}
                    >
                      {hasThinkingConfig && <span className="local-effort-badge">{thinkingBadgeLabel}</span>}
                      <span className="local-model-name">{currentModel?.name}</span>
                      <ChevronDown size={12} aria-hidden="true" />
                    </button>

                    <div
                      ref={modelPopoverRef}
                      id={modelPopoverId}
                      popover="auto"
                      className="local-popover local-popover-model"
                      data-placement="top-end"
                    >
                      <div className="local-popover-section">
                        <p className="local-popover-label">选择模型</p>
                        <div className="local-model-list">
                          {catalog.models.map((model) => {
                            const selected = model.id === chosenModel;
                            const quote = model.billingQuote
                              ? ` · ${model.billingQuote.currency} ${model.billingQuote.input} 输入 / ${model.billingQuote.output} 输出`
                              : '';
                            return (
                              <button
                                key={model.id}
                                type="button"
                                className="local-model-option"
                                aria-pressed={selected}
                                disabled={busy || active}
                                onClick={() => {
                                  setModelId(model.id);
                                  localStorage.setItem('desktop-local-model', model.id);
                                }}
                              >
                                <span className="local-model-option-head">
                                  <strong>{model.name}</strong>
                                  {selected && <Check size={13} aria-hidden="true" />}
                                </span>
                                <span className="local-model-option-sub">{model.providerName}{quote}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {!!currentModel?.thinking?.modes?.length && (
                        <div className="local-popover-section">
                          <p className="local-popover-label">思考模式</p>
                          <div className="local-segment-group" role="group" aria-label="思考模式">
                            {['default', ...currentModel.thinking.modes.filter((value) => value !== 'default')].map((value) => (
                              <button
                                key={value}
                                type="button"
                                className="local-segment-btn"
                                aria-pressed={mode === value}
                                disabled={busy || active}
                                onClick={() => setThinkingMode(value)}
                              >
                                {value === 'default' ? '默认' : value === 'enabled' ? '开启' : '关闭'}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {!!efforts.length && (
                        <div className="local-popover-section">
                          <p className="local-popover-label">思考强度</p>
                          <div className="local-segment-group" role="group" aria-label="思考强度">
                            {['', ...efforts].map((value) => (
                              <button
                                key={value || 'default'}
                                type="button"
                                className="local-segment-btn"
                                aria-pressed={effort === value}
                                disabled={busy || active}
                                onClick={() => setThinkingEffort(value)}
                              >
                                {formatEffortLabel(value)}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  </> : <p className="local-composer-status muted" role="status">
                    {catalogError || (catalog ? '账号没有可用模型。' : '正在读取模型目录…')}
                    {(catalogError || catalog) && <> <a href="/">登录或检查账号</a>{' '}
                      <button type="button" onClick={() => refreshCatalog((value) => value + 1)}>刷新模型</button></>}
                  </p>}

                  {activeTurn ? (
                    <button
                      type="button"
                      className="primary local-send-btn is-stop"
                      disabled={stoppingTurnId === activeTurn.id}
                      aria-label="停止本轮执行"
                      title={stoppingTurnId === activeTurn.id ? '正在停止…' : '停止本轮执行'}
                      onClick={() => void stopTurn(activeTurn.id)}
                    >
                      <Square size={13} aria-hidden="true" />
                    </button>
                  ) : (
                    <button
                      type="submit"
                      className="primary local-send-btn"
                      disabled={busy || !draft.trim() || (!catalog && !catalogError)}
                      aria-label={chosenModel ? '发送消息' : '保存消息'}
                      title={chosenModel ? '发送消息' : '保存消息'}
                    >
                      <ArrowUp size={16} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="local-footer-status">
              {view.turns.length > 0 && <span>{view.turns.length} 轮{sessionStepCount > 0 ? ` · ${sessionStepCount} 步` : ''}</span>}
              {sessionUsage && <>
                {view.turns.length > 0 && <span aria-hidden="true">·</span>}
                <span className="local-meta-usage">{formatCompactTokens(sessionUsage.total)} tok</span>
              </>}
              {(view.turns.length > 0 || sessionUsage) && <span aria-hidden="true">·</span>}
              <span className="local-footer-ws" title={project.workspacePath ?? undefined}>
                {project.workspacePath ? `工作区：${wsShortName}` : '未绑定工作区'}
              </span>
            </div>
          </form>
        </>}
    </main>
    {webPreview && webPreview.sessionId === session?.id && <WebSnapshotDialog
      key={webPreview.source.snapshotId ?? webPreview.source.url}
      load={loadWebPreview}
      loadScreenshot={bridge?.browserSnapshotImage ? loadWebPreviewScreenshot : undefined}
      source={webPreview.source} trigger={webPreview.trigger} onClose={() => setWebPreview(undefined)} />}
    {editor && <LocalEditorDialog editor={editor} busy={busy} error={confirm ? '' : dialogError} cancel={closeEditor}
      askArchive={askArchive} save={(action) => void update(action, true).then((ok) => { if (ok) closeEditor(); })} />}
    <ConfirmDialog open={!!confirm} title={confirm?.title ?? ''} message={confirm?.message ?? ''} confirmLabel={confirm?.label ?? ''}
      busy={busy} danger error={dialogError} onConfirm={() => void acceptConfirmation()} onCancel={cancelConfirmation} />
  </div>;
}

function TurnWebSourcesStrip({ sources, openWebSource, openUrlInBrowser }: {
  sources: LocalWebSource[];
  openWebSource: (source: WebSource, trigger: HTMLButtonElement) => void;
  openUrlInBrowser?: (url: string, source?: WebSource) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const collapseLimit = 4;
  const visible = expanded || sources.length <= collapseLimit ? sources : sources.slice(0, 3);
  const hiddenCount = sources.length - visible.length;
  const mod = primaryExternalModifierLabel();

  return (
    <div className="local-reply-sources" role="region" aria-label={`本轮参考网页（${sources.length} 个）`}>
      {visible.map((source, index) => {
        const host = formatWebSourceHost(source.url);
        const title = source.title || host || source.url;
        const capture = webSourceCaptureLabel(source);
        const isBrowser = source.captureMethod === 'desktop_browser';
        const tooltip = [title, host, capture].filter(Boolean).join(' · ');
        const href = source.url.includes('[已脱敏]') ? '' : stripSnapshotFragment(safeExternalLink(source.url));
        const inner = <>
          <Globe size={12} className="local-source-chip-icon" aria-hidden="true" />
          <span className="local-source-chip-title">{title}</span>
          {host && host !== title && <span className="local-source-chip-host">{host}</span>}
          {isBrowser && <span className="local-source-chip-tag">浏览器</span>}
        </>;
        if (openUrlInBrowser && href) {
          return (
            <a
              key={source.snapshotId ?? `${source.url}-${index}`}
              className="local-source-chip"
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              title={`${tooltip}（点击在侧栏打开，${mod}+点击在系统浏览器打开）`}
              onClick={(event) => {
                if (!isPlainPrimaryClick(event)) return;
                event.preventDefault();
                openUrlInBrowser(href, source);
              }}
            >
              {inner}
            </a>
          );
        }
        if (source.snapshotId) {
          return (
            <button
              key={source.snapshotId}
              type="button"
              className="local-source-chip"
              aria-haspopup="dialog"
              title={tooltip}
              onClick={(event) => openWebSource(source, event.currentTarget)}
            >
              {inner}
            </button>
          );
        }
        if (href) {
          return (
            <a
              key={`${source.url}-${index}`}
              className="local-source-chip"
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              title={tooltip}
            >
              {inner}
            </a>
          );
        }
        return (
          <span key={`${source.url}-${index}`} className="local-source-chip is-static" title={tooltip}>
            {inner}
          </span>
        );
      })}
      {hiddenCount > 0 && (
        <button
          type="button"
          className="local-source-chip local-source-more"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          +{hiddenCount} 个来源
        </button>
      )}
      {expanded && sources.length > collapseLimit && (
        <button
          type="button"
          className="local-source-chip local-source-more"
          aria-expanded={true}
          onClick={() => setExpanded(false)}
        >
          收起
        </button>
      )}
    </div>
  );
}

function useDomOverlayOcclusion(): boolean {
  const [occluded, setOccluded] = useState(false);
  useEffect(() => {
    const check = () => {
      const hasDialog = Boolean(document.querySelector('dialog[open]'));
      let hasPopover = false;
      try {
        hasPopover = Boolean(document.querySelector('[popover]:popover-open'));
      } catch {
        hasPopover = Boolean(document.querySelector('[popover].\\:popover-open'));
      }
      setOccluded(hasDialog || hasPopover);
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'class'],
    });
    document.addEventListener('toggle', check, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('toggle', check, true);
    };
  }, []);
  return occluded;
}

function useWorkspaceStatus(bridge: DesktopLocalBridge | undefined, projectId: string | undefined, path: string | null | undefined, revision: number): WorkspaceStatus | 'checking' {
  const [status, setStatus] = useState<{ projectId: string; path: string; value: WorkspaceStatus }>();
  useEffect(() => {
    if (!bridge || !projectId || !path) return;
    let stale = false;
    let checking = false;
    const refresh = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        const result = await bridge.workspaceStatus(projectId);
        if (!stale) setStatus({ projectId, path, value: result.ok ? result.value : 'unavailable' });
      } catch {
        if (!stale) setStatus({ projectId, path, value: 'unavailable' });
      } finally {
        checking = false;
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 15000);
    window.addEventListener('focus', refresh);
    return () => {
      stale = true;
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [bridge, projectId, path, revision]);
  if (!path) return 'unbound';
  return status && status.projectId === projectId && status.path === path ? status.value : 'checking';
}

function useExecutions(bridge: DesktopLocalBridge | undefined, sessionId: string | undefined) {
  const [data, setData] = useState<{ sessionId: string; executions: LocalExecution[] }>();
  const [failure, setFailure] = useState<{ sessionId: string; message: string }>();
  const refreshRef = useRef<() => void>(null);
  const refresh = useCallback(() => refreshRef.current?.(), []);
  useEffect(() => {
    if (!bridge || !sessionId) return;
    let alive = true;
    let reading = false;
    let dirty = false;
    const read = async () => {
      reading = true;
      dirty = false;
      try {
        const result = await bridge.executions(sessionId);
        if (!alive) return;
        if (result.ok) {
          setData({ sessionId, executions: result.value });
          setFailure(undefined);
        } else setFailure({ sessionId, message: result.message });
      } catch {
        if (alive) setFailure({ sessionId, message: '无法读取本地执行记录。' });
      } finally {
        reading = false;
        if (alive && dirty) void read();
      }
    };
    refreshRef.current = () => {
      if (reading) dirty = true;
      else void read();
    };
    const unsubscribe = bridge.onExecutionChange((changed) => { if (changed === sessionId) refresh(); });
    refresh();
    return () => {
      alive = false;
      unsubscribe();
      refreshRef.current = null;
    };
  }, [bridge, sessionId, refresh]);
  return { executions: data?.sessionId === sessionId ? data?.executions ?? [] : [],
    error: failure?.sessionId === sessionId ? failure?.message : undefined, refresh };
}
