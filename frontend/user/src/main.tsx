import type { Skill } from './conversations';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Archive, Bot, Brain, CalendarClock, Check, ChevronDown, CircleAlert, Download, FolderOpen, Gauge, Megaphone, MessagesSquare, PanelLeft, PanelRight, RefreshCw, SquarePen, Store, X } from 'lucide-react';
import { ApiError, requireOk, useConversations, exportLabels, type Api, type ExportFormat, type ExportRequest, type Request, type ClarificationReply, type TransformConfirm } from './conversations';
import { readSkillCommand } from './skillCommand';
import { createAnnouncementsClient, type Announcement } from './features/announcements/index.mts';
import { Login } from './Login';
import { Brand } from './Brand';
import { ConversationMessages } from './ConversationMessages';
import { FileReader } from './FileReader';
import { FileLibrary } from './FileLibrary';
import type { OpenFileReader, ReaderFile } from './fileReaderTypes';
import { ClarificationPanel } from './ClarificationPanel';
import { clearTaskRunLocation, readTaskRunLocation } from './taskRunLocation';
import { ScheduledTasks } from './ScheduledTasks';
import { SkillMarket } from './SkillMarket';
import { Composer } from './Composer';
import type { AgentFileSource, AgentThreadTarget } from '../../agent-activity';
import { AgentMCPConfirmations, MCPConnections, MCPConfirmation, type MCPReply, type MCPSelection, type MCPSettings } from './MCP';
import { ContextUsage, type ModelContext } from './ContextUsage';
import { trackSessionActivity } from '../../session-activity';
import { AccountForm, useAccountCapabilities } from './account';
import { AccountMenu } from './Profile';
import { QQSessions } from './QQSessions';
import { ConversationSidebar, type SidebarTab } from './ConversationSidebar';
import { useConversationAgents } from './ConversationAgents';
import { readDocumentLocation } from './DocumentPreview';
import { ConversationHistory } from './ConversationHistory';
import { ProjectDialogs, type ProjectDialog } from './CloudProjects';
import { ConversationShareControls } from './ConversationShare';
import { SidebarResize, useSidebarWidths } from './SidebarResize';
import { keepDrawerFocus } from './drawerFocus';
import { useDraftAttachments } from './useDraftAttachments';
import { useAttachmentQuota } from './useAttachmentQuota';
import { initTheme } from '../../theme';
import { initToast } from '../../toast';
import '../../workspace.css';
import './styles.css';

initTheme();
initToast();

type Model = ModelContext & { name: string; providerName: string; thinking?: { modes?: string[]; efforts: string[] };
  billingQuote?: { version: string; currency: string; input: string; cacheRead: string; cacheWrite: string; output: string };
};
const modeLabel: Record<string, string> = { default: '默认', enabled: '开启', disabled: '关闭' };
const errorText = (error: unknown) => error instanceof Error ? error.message : '请求失败';
const drawerQuery = '(max-width: 920px)';
const detailsKey = 'personal-agent:details-open';

function readDesktopDetails() {
  try { return localStorage.getItem(detailsKey) !== 'false'; }
  catch { return true; }
}
function linkedConversation() {
  const id = new URLSearchParams(location.search).get('conversation') ?? '';
  return /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id) ? id : '';
}
function linkedMessage() {
  const id = new URLSearchParams(location.search).get('message') ?? '';
  return /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id) ? id : '';
}

const publicAccountPurpose = ({ '/register': 'register', '/forgot-password': 'reset' } as const)
  [location.pathname as '/register' | '/forgot-password'];

function AccountLayout({ children }: { children: ReactNode }) {
  return <main className="login">
    <div className="login-content">
      <Brand />
      {children}
    </div>
  </main>;
}

function App() {
  const selfServiceEnabled = useAccountCapabilities();
  const [user, setUser] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [accountNotice, setAccountNotice] = useState(sessionStorage.getItem('personal-agent:account-notice') ??
    (new URLSearchParams(location.search).has('passwordUpdated') ? '密码已更新，请重新登录。' : ''));
  useEffect(() => {
    sessionStorage.removeItem('personal-agent:account-notice');
    if (publicAccountPurpose) return;
    const linkedRun = readTaskRunLocation();
    if (!linkedRun) clearTaskRunLocation();
    const target = new URLSearchParams(location.search).get('adminPath');
    const params = new URLSearchParams(target ? { adminPath: target } : {});
    void fetch('/v1/session/destination?' + params, { cache: 'no-store', redirect: 'error' })
      .then(async (response) => {
        if (response.ok) {
          const { path } = await response.json();
          if (!linkedRun && path.startsWith('/admin/')) {
            location.replace(path);
            return;
          }
          if (target && !linkedRun) history.replaceState(null, '', '/');
          setUser(true);
        }
        if (response.status >= 500) setError('无法连接登录服务，请重试。');
      })
      .catch(() => setError('无法连接登录服务，请重试。'))
      .finally(() => setLoading(false));
  }, []);

  const clearSession = useCallback(async (message = '') => {
    setUser(false);
    setError(message);
  }, []);
  async function passwordChanged(message: string) {
    await clearSession();
    setAccountNotice(message);
  }

  if (publicAccountPurpose && !selfServiceEnabled) return <AccountLayout>
    <p role="status">{selfServiceEnabled === undefined ? '正在读取账号服务状态…' : '此账号服务暂不可用。'}</p>
    <a href="/">返回登录</a>
  </AccountLayout>;
  if (publicAccountPurpose) return <AccountLayout>
    <AccountForm purpose={publicAccountPurpose} finished={(message) => {
      sessionStorage.setItem('personal-agent:account-notice', message);
      location.replace('/');
    }} />
  </AccountLayout>;
  if (user) return <Workspace selfServiceEnabled={selfServiceEnabled === true} authFailed={clearSession} passwordChanged={passwordChanged} signOut={async () => {
    const response = await fetch('/v1/session/logout', { method: 'POST' });
    if (!response.ok) throw new Error('退出失败，请重试。');
    await clearSession();
  }} />;
  return <AccountLayout>
    <h1>登录</h1>
    {error && <p role="alert" className="error"><CircleAlert size={17} /> {error}</p>}
    {!loading && accountNotice && <p role="status" className="account-notice">{accountNotice}</p>}
    {loading ? <p role="status">正在验证登录…</p> : <Login signedIn={() => {
      if (!linkedConversation() && !readTaskRunLocation()) history.replaceState(null, '', '/');
      setError('');
      setAccountNotice('');
      setUser(true);
    }} />}
    {selfServiceEnabled && !loading && <nav className="account-actions" aria-label="账号">
      <a href="/register">注册账号</a><a href="/forgot-password">忘记密码</a>
    </nav>}
    <a className="android-download" href="/download"><Download size={16} aria-hidden="true" />下载 Android App</a>
  </AccountLayout>;
}

function Workspace({ signOut, authFailed, passwordChanged, selfServiceEnabled }: {
  selfServiceEnabled: boolean;
  signOut: () => Promise<void>; authFailed: (message: string) => Promise<void>;
  passwordChanged: (message: string) => Promise<void>;
}) {
  const { request, api, announcements } = useMemo(() => {
    const request: Request = async (path, options) => {
      const headers = new Headers(options?.headers);
      if (typeof options?.body === 'string' && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      const response = await fetch(path, { ...options, headers });
      if (response.status === 401) void authFailed('登录已过期，请重新登录。');
      if (response.status === 403 &&
          (await response.clone().json().catch(() => undefined))?.error?.code === 'ACCOUNT_SUSPENDED') {
        void authFailed('当前账号已停用。');
      }
      return response;
    };
    const api: Api = async (path, options) => {
      const response = await requireOk(await request(path, options));
      return response.status === 204 ? undefined : response.json();
    };
    return { request, api, announcements: createAnnouncementsClient(api) };
  }, [authFailed]);
  useEffect(() => trackSessionActivity(() => void authFailed('登录已过期，请重新登录。')), [authFailed]);
  const [mcpSettings, setMCPSettings] = useState<MCPSettings>();
  const updateMCPSettings = useCallback((settings: MCPSettings) => {
    setMCPSettings(settings);
    setMCPSelection((current) => {
      const ids = current.ids.filter((id) => settings.items.some((item) => item.id === id && item.enabled));
      return ids.length === current.ids.length ? current : { mode: current.mode, ids };
    });
  }, []);
  const [mcpSelection, setMCPSelection] = useState<MCPSelection>({ mode: 'auto', ids: [] });
  const [mcpDialogOpen, setMCPDialogOpen] = useState(false);
  const [mcpTarget, setMCPTarget] = useState<string>();
  const mcpDialog = useRef<HTMLDialogElement>(null);
  const mcpReturnFocus = useRef<HTMLElement>(null);
  useEffect(() => {
    const request = new AbortController();
    void api<MCPSettings>('/v1/mcp/connections', { signal: request.signal })
      .then(setMCPSettings).catch(() => undefined);
    return () => request.abort();
  }, [api]);
  function openMCPSettings(connectionId?: string) {
    mcpReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setMCPTarget(connectionId);
    mcpDialog.current?.showModal();
    setMCPDialogOpen(true);
  }
  const [documentTarget, setDocumentTarget] = useState(readDocumentLocation);
  const [selected, select] = useState(linkedConversation);
  const [draftProjectId, setDraftProjectId] = useState('');
  const [projectDialog, showProjectDialog] = useState<ProjectDialog>();
  const projectDialogTrigger = useRef<HTMLElement | null>(null);
  function openProjectDialog(dialog: ProjectDialog, trigger?: HTMLElement) {
    projectDialogTrigger.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    showProjectDialog(dialog);
  }
  function closeProjectDialog(moved = false) {
    showProjectDialog(undefined);
    requestAnimationFrame(() => {
      const target = moved ? document.getElementById('cloud-project-history-search') : projectDialogTrigger.current;
      if (target?.isConnected) target.focus();
      if (document.activeElement !== target) document.getElementById('workspace-main')?.focus();
    });
  }
  const [targetMessage, setTargetMessage] = useState(() => linkedConversation() ? linkedMessage() : '');
  const [models, setModels] = useState<Model[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [conversationModels, setConversationModels] = useState<Record<string, string>>({});
  const { list, projects, projectRevision, scheduledTasksEnabled, hasScheduledTasks, exportFormats, detail, detailError, detailNotice, connection, error, resync,
    windowLoading, windowError, loadOlder, loadNewer, retryWindow, agentRevision, fileRevision, applyEmailDraftUpdate } = useConversations(api, request, selected, targetMessage);
  const currentProjectId = selected ? (list.find(({ id }) => id === selected) ?? detail?.conversation)?.projectId : draftProjectId;
  const currentProject = projects.find(({ id }) => id === currentProjectId);
  const agents = useConversationAgents(api, selected, agentRevision);
  const activeAgents = agents.data?.active?.length ?? 0;
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('files');
  const [agentTarget, setAgentTarget] = useState<AgentThreadTarget>();
  const sidebarOpener = useRef<HTMLButtonElement | null>(null);
  const previousModel = detail?.hasNewer ? detail.latestModelId
    : [...(detail?.messages ?? [])].reverse().find(({ role, modelId, scheduledRunId }) => role === 'assistant' && !!modelId && !scheduledRunId)?.modelId;
  const modelId = (selected && (conversationModels[selected] || previousModel)) || defaultModel;
  const currentModel = models.find(({ id }) => id === modelId);
  const thinking = currentModel?.thinking;
  const [thinkingMode, setThinkingMode] = useState('default');
  const [thinkingEffort, setThinkingEffort] = useState('');
  const mode = thinking?.modes?.includes(thinkingMode) ? thinkingMode : 'default';
  const availableEfforts = mode === 'disabled' ? [] :
    (thinking?.efforts ?? []).filter((value) => mode !== 'enabled' || value !== 'none');
  const effort = availableEfforts.includes(thinkingEffort) ? thinkingEffort : '';
  const drafts = useDraftAttachments(api);
  const attachmentRevision = detail?.messages.flatMap(({ attachments }) => attachments?.map(({ id }) => id) ?? []).join(',') ?? '';
  const { quota, error: quotaError, refresh: refreshQuota } = useAttachmentQuota(api, selected, attachmentRevision);
  const widths = useSidebarWidths();
  const [prompt, setPrompt] = useState('');
  const [replyToClarification, setReplyToClarification] = useState('');
  const [skills, setSkills] = useState<Skill[]>([]);
  const [newDraft, setNewDraft] = useState(0);
  const [sending, setSending] = useState(false);
  const [stoppingTurn, setStoppingTurn] = useState('');
  const inFlight = useRef(false);
  const [dismissedFollowUp, setDismissedFollowUp] = useState<{ conversationId: string; messageId: string }>();
  const pendingSubmission = useRef<{ body: string; key: string } | null>(null);
  const pendingInstruction = useRef<{ turnId: string; content: string; operationId: string } | undefined>(undefined);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [failure, setFailure] = useState('');
  const [linkedRun, setLinkedRun] = useState(readTaskRunLocation);
  const [workspacePage, setWorkspacePage] = useState<'chat' | 'announcements' | 'tasks' | 'files' | 'skills' | 'qq'>(() => linkedRun ? 'tasks' : 'chat');
  const showChat = workspacePage === 'chat';
  const [creatingTask, setCreatingTask] = useState(false);
  const [scheduleNotice, setScheduleNotice] = useState('');
  const scheduleTrigger = useRef<HTMLButtonElement>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [reader, setReader] = useState<{ conversation: string; file: ReaderFile; trigger: HTMLButtonElement }>();
  const activeReader = reader && ((showChat && reader.conversation === selected) || workspacePage === 'files') ? reader : undefined;
  const readerHistory = useRef(false);
  const readerClosing = useRef(false);
  const restoreReaderFocus = useRef<HTMLButtonElement | null>(null);
  const [narrow, setNarrow] = useState(() => matchMedia(drawerQuery).matches);
  const [historyOpen, setHistoryOpen] = useState(!narrow);
  const [detailsOpen, setDetailsOpen] = useState(() => {
    if (documentTarget) return true;
    if (narrow) return false;
    return readDesktopDetails();
  });
  const [unreadAnnouncements, setUnreadAnnouncements] = useState(false);
  const [highlighted, setHighlighted] = useState('');
  const [jumpTarget, setJumpTarget] = useState(() => linkedConversation() ? linkedMessage() : '');
  const historyToggle = useRef<HTMLButtonElement>(null);
  const historyClose = useRef<HTMLButtonElement>(null);
  const detailsToggle = useRef<HTMLButtonElement>(null);
  const accountToggle = useRef<HTMLButtonElement>(null);
  const modalDrawer = narrow && (historyOpen || (detailsOpen && showChat));
  const highlightTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const locateFrame = useRef(0);
  const messageList = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const activeTurn = detail?.messages.find(({ status }) => status === 'queued' || status === 'generating');
  const generating = !!activeTurn || !!list.find(({ id }) => id === selected)?.activeStatus;
  const instructionTurnId = !detail?.conversation.archived ? detail?.agentInputTurnId : undefined;
  const canSendInstruction = !!(instructionTurnId && prompt.trim() && !sending && !drafts.files.length);
  const canSend = !!(prompt.trim() && currentModel && !generating && !sending && !currentProject?.archived && drafts.files.every(({ remote }) => remote));

  useEffect(() => {
    const popReader = () => {
      readerHistory.current = false;
      readerClosing.current = false;
      setReader(undefined);
    };
    window.addEventListener('popstate', popReader);
    return () => window.removeEventListener('popstate', popReader);
  }, []);
  useLayoutEffect(() => {
    if (activeReader) {
      restoreReaderFocus.current = activeReader.trigger;
    } else if (restoreReaderFocus.current) {
      const trigger = restoreReaderFocus.current;
      restoreReaderFocus.current = null;
      requestAnimationFrame(() => {
        if (trigger.isConnected && trigger.getClientRects().length && getComputedStyle(trigger).visibility === 'visible') {
          trigger.focus({ preventScroll: true });
        } else {
          detailsToggle.current?.focus({ preventScroll: true });
        }
      });
    }
  }, [activeReader]);

  const openFileReader: OpenFileReader = (file, trigger) => {
    const conversation = file.conversationId ?? selected;
    if (!conversation || readerClosing.current) return;
    if (!readerHistory.current) {
      history.pushState(history.state, '', location.href);
      readerHistory.current = true;
    }
    setReader({ conversation, file, trigger });
  };

  function closeFileReader() {
    if (readerClosing.current) return;
    if (readerHistory.current) {
      readerClosing.current = true;
      history.back();
    } else {
      setReader(undefined);
    }
  }

  useLayoutEffect(() => { following.current = true; }, [selected]);
  useEffect(() => {
    const url = new URL(location.href);
    if (selected) url.searchParams.set('conversation', selected);
    else url.searchParams.delete('conversation');
    if (selected && targetMessage) url.searchParams.set('message', targetMessage);
    else url.searchParams.delete('message');
    if (url.href !== location.href) history.replaceState(history.state, '', url);
  }, [selected, targetMessage]);
  useEffect(() => {
    const viewport = matchMedia(drawerQuery);
    function resized() {
      setNarrow(viewport.matches);
      setHistoryOpen(!viewport.matches);
      if (viewport.matches) {
        setDetailsOpen(false);
      } else {
        setDetailsOpen(readDesktopDetails());
      }
    }
    viewport.addEventListener('change', resized);
    return () => viewport.removeEventListener('change', resized);
  }, []);
  useEffect(() => {
    if (narrow && historyOpen) historyClose.current?.focus();
    if (narrow && detailsOpen && showChat && !document.getElementById('conversation-sidebar')?.contains(document.activeElement)) {
      document.querySelector<HTMLButtonElement>('#conversation-sidebar [aria-selected="true"]')?.focus();
    }
  }, [narrow, historyOpen, detailsOpen, showChat]);
  useEffect(() => () => {
    clearTimeout(highlightTimer.current);
    cancelAnimationFrame(locateFrame.current);
  }, []);
  useLayoutEffect(() => {
    const region = messageList.current;
    if (region && following.current) region.scrollTop = region.scrollHeight;
  }, [detail?.messages, showChat, showPassword]);

  function openConversation(id: string, messageId?: string, source?: AgentFileSource) {
    if (inFlight.current) return;
    if (id !== selected && readerHistory.current) closeFileReader();
    if (documentTarget && documentTarget.conversation !== id) {
      setDocumentTarget(undefined);
      const url = new URL(location.href);
      for (const key of ['conversation', 'attachment', 'source', 'cell']) url.searchParams.delete(key);
      history.replaceState(null, '', url);
    }
    if (id !== selected || !id) {
      pendingSubmission.current = null;
      pendingInstruction.current = undefined;
      setDismissedFollowUp(undefined);
      if (!id) setNewDraft((draft) => draft + 1);
      setPrompt('');
      setReplyToClarification('');
      drafts.clear(true);
    }
    setDraftProjectId('');
    select(id);
    const sourceMessage = source?.sessionId ? '' : messageId ?? '';
    setTargetMessage(sourceMessage);
    setJumpTarget(sourceMessage);
    setAgentTarget(undefined);
    if (source?.sessionId) locateAgent(source);
    setHighlighted('');
    setWorkspacePage('chat');
    setCreatingTask(false);
    setScheduleNotice('');
    if (narrow) setHistoryOpen(false);
    if (!id) requestAnimationFrame(() => composer.current?.focus());
    else if (narrow && historyOpen) requestAnimationFrame(() => historyToggle.current?.focus());
  }

  function closeHistory() {
    setHistoryOpen(false);
    requestAnimationFrame(() => historyToggle.current?.focus());
  }

  function closeDetails() {
    setDetailsOpen(false);
    if (!narrow) { try { localStorage.setItem(detailsKey, 'false'); } catch { /* ignore */ } }
    const trigger = sidebarOpener.current;
    sidebarOpener.current = null;
    requestAnimationFrame(() => (trigger?.getClientRects().length ? trigger : detailsToggle.current)?.focus());
  }
  function locateAgent(source: AgentFileSource, trigger?: HTMLButtonElement) {
    if (!source.sessionId) return;
    setAgentTarget({ sessionId: source.sessionId, activityId: source.activityId });
    sidebarOpener.current = trigger ?? null;
    setSidebarTab('agents');
    if (!detailsOpen) toggleDetails();
    requestAnimationFrame(() => {
      if (document.activeElement?.id !== 'agent-activity-' + source.activityId) {
        document.getElementById('sidebar-tab-agents')?.focus();
      }
    });
  }
  function openAgentThread(sessionId: string, trigger: HTMLButtonElement) {
    if (!sessionId) return;
    setAgentTarget({ sessionId });
    sidebarOpener.current = trigger;
    setSidebarTab('agents');
    if (!detailsOpen) toggleDetails();
    requestAnimationFrame(() => document.getElementById('sidebar-tab-agents')?.focus());
  }
  function showAgentSidebar(trigger: HTMLButtonElement) {
    sidebarOpener.current = trigger;
    setSidebarTab('agents');
    if (!detailsOpen) toggleDetails();
    requestAnimationFrame(() => document.getElementById('sidebar-tab-agents')?.focus());
  }
  function toggleDetails() {
    const next = !detailsOpen;
    setDetailsOpen(next);
    if (!narrow) { try { localStorage.setItem(detailsKey, String(next)); } catch { /* ignore */ } }
    if (narrow) setHistoryOpen(false);
  }

  const locateMessage = useCallback((id: string) => {
    const message = document.getElementById('message-' + id);
    if (!message) return;
    if (narrow) setDetailsOpen(false);
    following.current = false;
    setHighlighted(id);
    clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlighted(''), 1800);
    cancelAnimationFrame(locateFrame.current);
    locateFrame.current = requestAnimationFrame(() => {
      message.focus({ preventScroll: true });
      message.scrollIntoView({ block: 'center' });
    });
  }, [narrow]);

  useLayoutEffect(() => {
    if (jumpTarget && detail?.messages.some(({ id }) => id === jumpTarget) &&
        document.getElementById('message-' + jumpTarget)) {
      locateMessage(jumpTarget);
      setJumpTarget('');
    }
  }, [detail, jumpTarget, locateMessage]);

  function locateSourceMessage(id: string) {
    if (document.getElementById('message-' + id)) {
      locateMessage(id);
    } else {
      setTargetMessage(id);
      setJumpTarget(id);
    }
  }

  async function refreshModels() {
    const { models } = await api<{ models: Model[] }>('/v1/models');
    setModels(models);
    if (!models.some(({ id }) => id === defaultModel)) {
      setDefaultModel(models[0]?.id ?? '');
      setThinkingMode('default');
      setThinkingEffort('');
    }
  }
  const refreshSkills = useCallback(async (signal?: AbortSignal) => {
    const { skills } = await api<{ skills: Skill[] }>('/v1/skills', { signal });
    if (!signal?.aborted) setSkills(skills);
  }, [api]);
  useEffect(() => {
    void refreshModels().catch((error) => setFailure(errorText(error)));
  }, [api]);
  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => void refreshSkills(controller.signal).catch(() => undefined);
    refresh();
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.removeEventListener('focus', refresh); };
  }, [refreshSkills]);
  useEffect(() => {
    const controller = new AbortController();
    const check = () => void announcements.list({ signal: controller.signal })
      .then((page) => { if (!controller.signal.aborted) setUnreadAnnouncements(page.items.some((item) => !item.readAt)); })
      .catch(() => undefined);
    check();
    window.addEventListener('focus', check);
    return () => { controller.abort(); window.removeEventListener('focus', check); };
  }, [announcements]);
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'o' && !sending) {
        event.preventDefault();
        setFailure('');
        openConversation('');
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  });

  const chatMessages = detail?.messages.filter((message) => !message.scheduledRunId) ?? [];
  const statuses = new Map(chatMessages.flatMap((message) => message.role === 'assistant' ? [[message.turnId, message.status] as const] : []));
  const answered = new Set(chatMessages.flatMap((message) => message.clarificationReplyTo && statuses.get(message.turnId) !== 'failed'
    ? [message.clarificationReplyTo] : []));
  const activeClarification = detail?.conversation.archived || detail?.hasNewer ? undefined : chatMessages.filter((message) =>
    message.status === 'completed' && message.clarification && !answered.has(message.turnId)).at(-1);
  const latestAssistant = chatMessages.filter((message) => message.role === 'assistant').at(-1);
  const followUpMessage = !detail?.hasNewer && !detail?.conversation.archived && !detail?.scheduledExecution &&
    latestAssistant?.status === 'completed' && latestAssistant.followUpQuestions?.length &&
    !(dismissedFollowUp?.conversationId === selected && dismissedFollowUp.messageId === latestAssistant.id)
    ? latestAssistant : undefined;
  const canSendFollowUp = !!currentModel && !generating && !sending && !replyToClarification;

  async function sendFollowUp(question: string, group: HTMLElement) {
    if (!selected || !followUpMessage || !canSendFollowUp || inFlight.current) return;
    const messageId = followUpMessage.id;
    const hadFocus = group.contains(document.activeElement);
    await enqueue(question, [], undefined, undefined, undefined, undefined, undefined, {
      messageId,
      dismiss: () => {
        if (group.contains(document.activeElement) || (hadFocus && document.activeElement === document.body)) {
          composer.current?.focus({ preventScroll: true });
        }
        setDismissedFollowUp({ conversationId: selected, messageId });
      },
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if ((selected && !detail) || inFlight.current) return;
    if (instructionTurnId) {
      if (canSendInstruction) await sendAgentInstruction(instructionTurnId);
      return;
    }
    if (!canSend) return;
    if (mcpSelection.mode === 'manual' && !mcpSelection.ids.length && !replyToClarification) {
      setFailure('请为本轮选择一个 MCP 连接。');
      return;
    }
    if (activeClarification && activeClarification.turnId === replyToClarification) {
      await enqueue(prompt.trim(), drafts.files.flatMap(({ remote }) => remote ? [remote] : []),
        undefined, undefined, undefined, { turnId: replyToClarification });
      return;
    }
    const command = readSkillCommand(prompt, skills);
    if (command && (!command.skill || !command.request)) {
      setFailure(command.ambiguous ? '找到多个同名技能，请从技能列表选择。'
        : command.skill ? '请输入要交给该技能的任务。' : '请从技能列表选择当前可用的技能。');
      return;
    }
    await enqueue(prompt.trim(), drafts.files.flatMap(({ remote }) => remote ? [remote] : []),
      undefined, undefined, command?.skill?.id);
  }

  async function sendAgentInstruction(turnId: string) {
    const content = prompt.trim();
    const previous = pendingInstruction.current;
    const operationId = previous?.turnId === turnId && previous.content === content ? previous.operationId : crypto.randomUUID();
    pendingInstruction.current = { turnId, content, operationId };
    inFlight.current = true;
    setSending(true);
    setFailure('');
    try {
      await api(`/v1/conversations/${selected}/turns/${turnId}/instructions`, {
        method: 'POST', body: JSON.stringify({ content, operationId }), signal: AbortSignal.timeout(15_000),
      });
      if (pendingInstruction.current?.operationId === operationId) {
        pendingInstruction.current = undefined;
        setPrompt((value) => value.trim() === content ? '' : value);
      }
    } catch (failure) {
      setFailure(failure instanceof ApiError ? failure.message : '指令未获确认，请重试。');
      if (failure instanceof ApiError && failure.code === 'AGENT_INPUT_CLOSED') resync();
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  async function retryTurn(turnId: string) {
    if (!selected || !currentModel || generating || sending || inFlight.current) return;
    const query = detail?.messages.find((message) => message.turnId === turnId && message.role === 'user');
    if (query && !query.clarificationReplyTo) await enqueue(query.content, query.attachments?.map(({ id }) => id) ?? [], turnId);
  }

  async function stopTurn(turnId: string) {
    setStoppingTurn(turnId);
    setFailure('');
    try {
      await api(`/v1/conversations/${selected}/turns/${turnId}/cancel`, { method: 'POST', signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      setFailure(error instanceof ApiError ? error.message : '停止请求未获确认，请重试。');
    } finally {
      setStoppingTurn((current) => current === turnId ? '' : current);
    }
  }

  async function exportReply(sourceMessageId: string, format: ExportFormat) {
    if (!selected || !currentModel || generating || sending || inFlight.current) return;
    await enqueue(`将这条回复导出为 ${exportLabels[format]}`, [], undefined, { format, sourceMessageId });
  }

  async function confirmTransform(draftId: string) {
    if (!selected || !currentModel || generating || sending || inFlight.current) return '当前有任务正在执行，请稍候。';
    return enqueue('', [], undefined, undefined, undefined, undefined, { draftId });
  }

  async function enqueue(content: string, attachmentIds: string[], retryOf?: string, exportRequest?: ExportRequest, skillId?: string, clarificationReply?: ClarificationReply, transformConfirm?: TransformConfirm,
    followUp?: { messageId: string; dismiss: () => void }, mcpConfirmationReply?: MCPReply) {
    const body = JSON.stringify({ content: content || undefined, modelId, projectId: !selected && draftProjectId || undefined, billingQuoteVersion: currentModel?.billingQuote?.version, skillId, export: exportRequest, clarificationReply, transformConfirm, followUpFromMessageId: followUp?.messageId, mcpConfirmationReply,
      ...(!clarificationReply && !transformConfirm && !mcpConfirmationReply && mcpSettings?.available && {
        mcpMode: mcpSelection.mode, mcpConnectionIds: mcpSelection.mode === 'manual' ? mcpSelection.ids : undefined,
      }),
      thinkingMode: mode !== 'default' ? mode : undefined, thinkingEffort: effort || undefined, attachmentIds, retryOf, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    const prior = pendingSubmission.current;
    const key = prior?.body === body ? prior.key : crypto.randomUUID();
    pendingSubmission.current = { body, key };
    inFlight.current = true;
    setSending(true);
    setFailure('');
    try {
      const result = await api<{ id?: string }>(selected ? `/v1/conversations/${selected}/turns` : '/v1/conversations', {
        method: 'POST', headers: { 'Idempotency-Key': key }, body,
        signal: AbortSignal.timeout(15_000),
      });
      if (!selected && result.id) select(result.id);
      if (attachmentIds.length && !retryOf) refreshQuota();
      if (detail?.hasNewer) {
        following.current = true;
        setTargetMessage('');
        setJumpTarget('');
        setHighlighted('');
      }
      pendingSubmission.current = null;
      followUp?.dismiss();
      if (!followUp && !retryOf && !exportRequest?.sourceMessageId && !clarificationReply?.answers?.length && !transformConfirm && !mcpConfirmationReply) {
        setPrompt('');
        drafts.clear(false);
      }
      if (!followUp) setReplyToClarification('');
      return;
    } catch (error) {
      if (!clarificationReply?.answers?.length && !transformConfirm && !mcpConfirmationReply) setFailure(error instanceof ApiError ? error.message : '发送未获确认，请重试。');
      if (error instanceof ApiError) {
        if (followUp && (['FOLLOW_UP_STALE', 'TURN_IN_PROGRESS'].includes(error.code) ||
            (error.status === 400 && error.code === 'INVALID_REQUEST'))) {
          followUp.dismiss();
          pendingSubmission.current = null;
          resync();
        }
        if (error.code === 'ATTACHMENT_LIMIT_REACHED') refreshQuota();
        if (['MODEL_NOT_FOUND', 'BILLING_PRICE_CHANGED'].includes(error.code)) await refreshModels().catch(() => undefined);
        if (['SKILL_NOT_INSTALLED', 'SKILL_DISABLED'].includes(error.code)) await refreshSkills().catch(() => undefined);
      }
      return error instanceof ApiError ? error.message : '发送未获确认，请重试。';
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  if (showPassword) return <AccountLayout>
    <AccountForm purpose="change" close={() => {
      setShowPassword(false);
      requestAnimationFrame(() => (narrow ? historyToggle.current : accountToggle.current)?.focus());
    }} finished={(message) => void passwordChanged(message)} />
  </AccountLayout>;

  const sidebarVisible = detailsOpen && showChat;
  return <div className="workspace" data-history-open={historyOpen} data-details-open={sidebarVisible} data-file-reader={!!activeReader && !narrow}
    style={{ '--left-width': widths.left + 'px', '--right-width': widths.right + 'px' } as CSSProperties}>
    <a className="skip-link" href="#workspace-main" hidden={modalDrawer}>跳到工作区</a>
    <header className="top" inert={modalDrawer}>
      <button ref={historyToggle} className="icon-button history-toggle" type="button" aria-label="会话列表"
        aria-controls="conversation-history" aria-expanded={historyOpen}
        onClick={() => { setHistoryOpen(!historyOpen); if (narrow) setDetailsOpen(false); }}><PanelLeft size={18} /></button>
      <h1 title={showChat ? detail?.conversation.title : undefined}>
        {workspacePage === 'qq' ? 'QQ 会话' : workspacePage === 'skills' ? '技能市场' : workspacePage === 'tasks' ? '定时任务' : workspacePage === 'files' ? '文件库' : workspacePage === 'announcements' ? '站内公告' : detail?.conversation.title ?? (selected ? '云端对话' : '新对话')}
      </h1>
      <div className="tools">
        {showChat && detail && <ConversationShareControls key={detail.conversation.id}
          api={api} conversation={detail.conversation} messages={detail.messages} partial={!!(detail.hasOlder || detail.hasNewer)} />}
        {showChat && detail?.conversation.archived && <span className="archived-status" role="status">
          <Archive size={14} /> 已归档
        </span>}
        {showChat && activeAgents > 0 && <button className="agent-indicator" type="button"
          aria-controls="conversation-sidebar" aria-expanded={sidebarVisible && sidebarTab === 'agents'}
          aria-label={'查看 ' + activeAgents + ' 个运行中的子 Agent'}
          onClick={(event) => showAgentSidebar(event.currentTarget)}><Bot size={16} aria-hidden="true" /> {activeAgents}</button>}
        {showChat && <span className="sync-status connection-dot" role="status" data-connected={connection === '实时同步'}>{connection}</span>}
        <button className="icon-button announcement-toggle" aria-label="公告" title="公告" aria-pressed={workspacePage === 'announcements'}
          onClick={() => { if (narrow) setHistoryOpen(false); setWorkspacePage((value) => value === 'announcements' ? 'chat' : 'announcements'); }}>
          <Megaphone size={16} aria-hidden="true" />
          {unreadAnnouncements && <span className="unread-dot" aria-hidden="true" />}
        </button>
        {showChat && <button ref={detailsToggle} className="icon-button" type="button" aria-label="对话侧栏" title="对话侧栏"
          aria-controls="conversation-sidebar" aria-expanded={sidebarVisible}
          onClick={() => {
            sidebarOpener.current = detailsToggle.current;
            if (activeReader) {
              closeFileReader();
              if (!sidebarVisible) toggleDetails();
            } else toggleDetails();
          }}><PanelRight size={17} /></button>}
      </div>
    </header>
    <aside id="conversation-history" className="sidebar" aria-label="对话列表" hidden={!historyOpen}
      role={narrow ? 'dialog' : undefined} aria-modal={narrow && historyOpen || undefined}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && historyOpen && (narrow || event.target === historyClose.current)) closeHistory();
        if (narrow) keepDrawerFocus(event);
      }}>
      <div className="history-heading">
        <Brand />
        <button ref={historyClose} className="icon-button" type="button" aria-label="收起会话列表" onClick={closeHistory}><X size={18} /></button>
      </div>
      <div className="history-start">
        <button className="new-chat primary" disabled={sending} onClick={() => { setFailure(''); openConversation(''); }}>
          <SquarePen size={16} aria-hidden="true" /><span>新建对话</span><kbd className="shortcut-hint" aria-hidden="true">⌘⇧O</kbd>
        </button>
        <div className="history-features">
          {(scheduledTasksEnabled || hasScheduledTasks || workspacePage === 'tasks') && <button type="button" className="history-schedules" aria-current={workspacePage === 'tasks' ? 'page' : undefined}
            onClick={() => {
              setCreatingTask(false);
              if (narrow) setDetailsOpen(false);
              if (activeReader) closeFileReader();
              setWorkspacePage('tasks');
              if (narrow) setHistoryOpen(false);
              requestAnimationFrame(() => document.getElementById('workspace-main')?.focus());
            }}><CalendarClock size={16} aria-hidden="true" /> 定时任务</button>}
          <button type="button" className="history-schedules" aria-current={workspacePage === 'files' ? 'page' : undefined}
            onClick={() => {
              setCreatingTask(false);
              if (narrow) setDetailsOpen(false);
              if (activeReader) closeFileReader();
              setWorkspacePage('files');
              if (narrow) setHistoryOpen(false);
              requestAnimationFrame(() => document.getElementById('workspace-main')?.focus());
            }}><FolderOpen size={16} aria-hidden="true" /> 文件库</button>
          <button type="button" className="history-schedules" aria-current={workspacePage === 'skills' ? 'page' : undefined}
            onClick={() => {
              setCreatingTask(false);
              if (activeReader) closeFileReader();
              setWorkspacePage('skills');
              if (narrow) { setHistoryOpen(false); setDetailsOpen(false); }
              requestAnimationFrame(() => document.getElementById('workspace-main')?.focus());
            }}><Store size={16} aria-hidden="true" /> 技能市场</button>
          <button type="button" className="history-schedules" aria-current={workspacePage === 'qq' ? 'page' : undefined}
            onClick={() => {
              if (activeReader) closeFileReader();
              setWorkspacePage('qq');
              if (narrow) { setHistoryOpen(false); setDetailsOpen(false); }
              requestAnimationFrame(() => document.getElementById('workspace-main')?.focus());
            }}><MessagesSquare size={16} aria-hidden="true" /> QQ 会话</button>
        </div>
      </div>
      <ConversationHistory list={list} projects={projects} selected={selected} disabled={sending} api={api}
        showProjectDialog={openProjectDialog} newProjectConversation={(id) => {
          openConversation('');
          setDraftProjectId(id);
        }}
        open={(id, messageId) => { setFailure(''); openConversation(id, messageId); }} />
      <AccountMenu selfServiceEnabled={selfServiceEnabled} toggleRef={accountToggle} api={api} openMCP={() => openMCPSettings()} signOut={signOut} changePassword={() => setShowPassword(true)} />
    </aside>
    {projectDialog && <ProjectDialogs state={projectDialog} projects={projects} revision={projectRevision} api={api}
      refresh={resync} close={closeProjectDialog} openConversation={openConversation} />}
    <MCPConnections api={api} dialog={mcpDialog} visible={mcpDialogOpen} target={mcpTarget} onChange={updateMCPSettings}
      onClose={() => {
        setMCPDialogOpen(false);
        const trigger = mcpReturnFocus.current;
        if (trigger?.isConnected) trigger.focus();
        else accountToggle.current?.focus();
      }} />
    {!narrow && historyOpen && <SidebarResize side="left" width={widths.left} maximum={widths.limit('left')} change={(width) => widths.set('left', width)} />}
    {!narrow && sidebarVisible && !activeReader && <SidebarResize side="right" width={widths.right} maximum={widths.limit('right')} change={(width) => widths.set('right', width)} />}
    <main id="workspace-main" tabIndex={-1} className={showChat && !selected ? 'main main-welcome' : 'main'} inert={modalDrawer}>
      {(failure || error) && <p role="alert" className="error workspace-error"><CircleAlert size={16} /> {failure || error}</p>}
      {workspacePage === 'qq' ? <QQSessions api={api} /> : workspacePage === 'skills' ? <SkillMarket api={api} onChange={refreshSkills} /> : workspacePage === 'tasks' ? <ScheduledTasks enabled={scheduledTasksEnabled} refreshCapability={resync} api={api} conversations={list} models={models} preferredModel={modelId} openConversation={openConversation}
        linkedRun={linkedRun} closeLinkedRun={() => { clearTaskRunLocation(); setLinkedRun(undefined); }} /> : workspacePage === 'files' ? <FileLibrary api={api} openConversation={openConversation} openFileReader={openFileReader} activeFileId={activeReader?.file.id} /> : workspacePage === 'announcements' ? <div className="announcement-area"><Announcements client={announcements} onReadChange={setUnreadAnnouncements} /></div> : <>
        {detail || !selected ? <>
          {detailNotice && <p role="status" className="workspace-notice">{detailNotice}</p>}
          {currentProject && <div className="cloud-project-location">
            <span>{currentProject.name}{currentProject.archived ? '（已归档）' : ''}</span>
            <button type="button" onClick={() => openProjectDialog({ kind: 'memories', project: currentProject })}>项目记忆</button>
          </div>}
          <ConversationMessages api={api}
            saveProjectMemory={currentProject && !currentProject.archived ? ({ id, content }) =>
              openProjectDialog({ kind: 'save', project: currentProject, conversationId: selected, messageId: id, content }) : undefined}
            openProjectSource={(source) => {
              if (source.conversationId) openConversation(source.conversationId, source.messageId);
              else {
                const project = projects.find(({ id }) => id === source.projectId);
                if (project) openProjectDialog({ kind: 'memories', project });
              }
            }} onSkillSaved={refreshSkills} selected={selected} messages={detail?.messages} highlighted={highlighted}
            unreadMessageId={list.find(({ id }) => id === selected)?.unreadResult?.messageId} canRead={!modalDrawer && !activeReader} openFileReader={openFileReader} activeFileId={activeReader?.file.id}
            canRetry={!!currentModel && !generating && !sending} retryTurn={retryTurn}
            exportFormats={detail?.scheduledExecution || detail?.conversation.archived ? [] : exportFormats} exportReply={exportReply}
            onConfirmTransform={confirmTransform} onEmailDraftUpdated={applyEmailDraftUpdate} openMCP={openMCPSettings} openAgent={openAgentThread}
            retryMCP={(turnId) => {
              const original = chatMessages.find((message) => message.role === 'user' && message.turnId === turnId);
              if (!original) return;
              if (original.attachments?.length) {
                setPrompt(original.content);
                setFailure('请重新添加原问题的附件后发送。');
              } else {
                setPrompt(original.content);
              }
              requestAnimationFrame(() => composer.current?.focus());
            }}
            followUp={followUpMessage && { messageId: followUpMessage.id, available: canSendFollowUp, send: sendFollowUp }}
            onSelectStarter={(text) => { setPrompt(text); requestAnimationFrame(() => composer.current?.focus()); }}
            scrollRegion={messageList} following={following}
            hasOlder={detail?.hasOlder} hasNewer={detail?.hasNewer}
            loadingOlder={windowLoading === 'older'} loadingNewer={windowLoading === 'newer'}
            windowError={windowError} retryWindow={retryWindow} loadOlder={loadOlder} loadNewer={loadNewer} />
          {activeClarification?.clarification && <ClarificationPanel
            key={activeClarification.turnId} turnId={activeClarification.turnId} request={activeClarification.clarification}
            autoOpen={activeClarification === latestAssistant && !creatingTask && !modalDrawer}
            available={!!currentModel && !generating && !sending}
            typing={replyToClarification === activeClarification.turnId}
            onType={() => { setReplyToClarification(activeClarification.turnId); composer.current?.focus(); }}
            stopTyping={() => setReplyToClarification('')}
            onAnswer={(answers) => {
              if (inFlight.current) return Promise.resolve('正在提交，请稍候。');
              return enqueue('', [], undefined, undefined, undefined, { turnId: activeClarification.turnId, answers });
            }} />}
          {selected && !detail?.hasNewer && !detail?.conversation.archived && latestAssistant?.status === 'completed' &&
            latestAssistant.steps?.some(({ activity }) => activity?.mcp?.confirmation === 'pending') &&
            <MCPConfirmation key={latestAssistant.turnId} api={api} conversationId={selected} turnId={latestAssistant.turnId}
              disabled={!currentModel || sending || generating} onDecide={async (reply) => {
                if (inFlight.current) return '正在提交，请稍候。';
                const error = await enqueue('', [], undefined, undefined, undefined, undefined, undefined, undefined, reply);
                if (!error) composer.current?.focus({ preventScroll: true });
                return error;
              }} />}
          {instructionTurnId && <AgentMCPConfirmations key={instructionTurnId} api={api} conversationId={selected}
            turnId={instructionTurnId} revision={agentRevision} returnFocus={composer} />}
          {scheduleNotice && <p role="status" className="schedule-notice">{scheduleNotice}</p>}
          {creatingTask && detail && !detail.conversation.archived && <ScheduledTasks key={`schedule-${selected}`} enabled={scheduledTasksEnabled} refreshCapability={resync} api={api} conversations={list} models={models}
            preferredModel={modelId} openConversation={openConversation} inConversation={{ id: selected, title: detail.conversation.title, description: prompt,
              close: (saved) => {
                setCreatingTask(false);
                if (saved) setScheduleNotice('定时任务已创建');
                requestAnimationFrame(() => scheduleTrigger.current?.focus());
              } }} />}
          {!detail?.scheduledExecution && <Composer key={selected || `new-${newDraft}`} composer={composer} prompt={prompt} onPromptChange={setPrompt}
            api={api} onTranscript={(text) => setPrompt((draft) => draft + (draft && !/\s$/u.test(draft) ? '\n' : '') + text)}
            sending={sending} instructionMode={!!instructionTurnId} canSend={instructionTurnId ? canSendInstruction :
              canSend && (mcpSelection.mode !== 'manual' || mcpSelection.ids.length > 0)} skills={skills}
            mcp={mcpSettings?.available ? { selection: mcpSelection, items: mcpSettings.items, change: setMCPSelection, manage: () => openMCPSettings() } : undefined}
            onStop={activeTurn && !activeTurn.scheduledRunId ? () => void stopTurn(activeTurn.turnId) : undefined} stopping={!!activeTurn && stoppingTurn === activeTurn.turnId}
            usage={<ContextUsage key={modelId} model={currentModel} messages={detail?.messages} prompt={prompt} hasAttachments={drafts.files.length > 0} />}
            onSubmit={(event) => void submit(event)} drafts={drafts} quota={quota} quotaError={quotaError} refreshQuota={refreshQuota}>
              <label className="visually-hidden" htmlFor="conversation-model">模型</label>
              <span className="select-pill model-select-pill">
                <Bot size={14} className="select-pill-icon" aria-hidden="true" />
                <select id="conversation-model" value={modelId} disabled={sending} onChange={(event) => {
                  const value = event.target.value;
                  if (selected) setConversationModels((choices) => ({ ...choices, [selected]: value }));
                  else setDefaultModel(value);
                  setThinkingMode('default');
                  setThinkingEffort('');
                }}>
                  {modelId && !currentModel && <option value={modelId} disabled>{modelId}（已停用）</option>}
                  {!modelId && !models.length && <option value="">暂无可用模型</option>}
                  {models.map(({ id, name, providerName, billingQuote }) => <option key={id} value={id}>
                    {name} · {providerName}{billingQuote ? ' · ' + billingQuote.currency + ' ' + billingQuote.input +
                      ' 输入 / ' + billingQuote.output + ' 输出（每百万 token）' : ''}
                  </option>)}
                </select>
                <ChevronDown size={13} className="select-pill-chevron" aria-hidden="true" />
              </span>
              {!!thinking?.modes?.length && <span className="select-pill">
                <Brain size={14} className="select-pill-icon" aria-hidden="true" />
                <select aria-label="本轮思考" value={mode} disabled={sending} onChange={(event) => {
                  setThinkingMode(event.target.value);
                  setThinkingEffort('');
                }}>
                  <option value="default">思考 · 默认</option>
                  {thinking.modes.map((value) => <option key={value} value={value}>思考 · {modeLabel[value]}</option>)}
                </select>
                <ChevronDown size={13} className="select-pill-chevron" aria-hidden="true" />
              </span>}
              {availableEfforts.length > 0 && <span className="select-pill">
                <Gauge size={14} className="select-pill-icon" aria-hidden="true" />
                <select aria-label="推理强度" value={effort} disabled={sending} onChange={(event) => setThinkingEffort(event.target.value)}>
                  <option value="">强度 · 默认</option>
                  {availableEfforts.map((value) => <option key={value} value={value}>强度 · {value}</option>)}
                </select>
                <ChevronDown size={13} className="select-pill-chevron" aria-hidden="true" />
              </span>}
              <button className="icon-button" type="button" aria-label="刷新模型目录" title="刷新模型目录"
                onClick={() => void refreshModels().then(() => setFailure('')).catch((error) => setFailure(errorText(error)))}>
                <RefreshCw size={15} />
              </button>
              {scheduledTasksEnabled && detail && !detail.conversation.archived && <button ref={scheduleTrigger} type="button"
                className="icon-button" aria-label="在此对话创建定时任务" title="在此对话创建定时任务" disabled={sending}
                onClick={() => { setScheduleNotice(''); setCreatingTask(true); }}><CalendarClock size={16} aria-hidden="true" /></button>}
          </Composer>}
        </> : <div className="empty-conversation">
          <p role={detailError ? 'alert' : 'status'} className={detailError ? 'error' : 'muted'}>{detailError || '正在加载对话…'}</p>
        </div>}
      </>}
    </main>
    {modalDrawer && <button className="drawer-backdrop" type="button" tabIndex={-1} aria-hidden="true"
      onClick={() => historyOpen ? closeHistory() : closeDetails()} />}
    <ConversationSidebar selected={selected} api={api} messages={detail?.messages} error={detailError}
      agents={agents} agentRevision={agentRevision} fileRevision={fileRevision} agentTarget={agentTarget} locateAgent={locateAgent} tab={sidebarTab} setTab={setSidebarTab}
      quota={quota} quotaError={quotaError} refreshQuota={refreshQuota} hidden={!sidebarVisible} drawer={narrow} close={closeDetails} locate={locateSourceMessage} documentTarget={documentTarget}
      openFileReader={openFileReader} activeFileId={activeReader?.file.id} />
    {activeReader && <FileReader key={activeReader.conversation + ':' + activeReader.file.id} file={activeReader.file}
      path={'/v1/conversations/' + activeReader.conversation + '/files/' + activeReader.file.id}
      api={api} request={request} narrow={narrow} close={closeFileReader} />}
  </div>;
}

function Announcements({ client, onReadChange }: { client: ReturnType<typeof createAnnouncementsClient>; onReadChange?: (hasUnread: boolean) => void }) {
  const [items, setItems] = useState<Announcement[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reading, setReading] = useState('');
  const [error, setError] = useState('');
  async function load(after?: string, signal?: AbortSignal) {
    setLoading(true);
    try {
      const page = await client.list({ cursor: after, signal });
      if (signal?.aborted) return;
      const nextItems = (previous: Announcement[]) => after ? [...previous, ...page.items.filter(({ id }) => !previous.some((item) => item.id === id))] : page.items;
      setItems((previous) => {
        const merged = nextItems(previous);
        onReadChange?.(merged.some((item) => !item.readAt));
        return merged;
      });
      setCursor(page.nextCursor);
      setError('');
    } catch (error) {
      if (!signal?.aborted) setError(errorText(error));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => { void load(undefined, controller.signal); };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.removeEventListener('focus', refresh); };
  }, [client]);

  async function read(id: string) {
    setReading(id);
    try {
      const { readAt } = await client.markRead(id);
      setItems((previous) => {
        const updated = previous.map((item) => item.id === id ? { ...item, readAt } : item);
        onReadChange?.(updated.some((item) => !item.readAt));
        return updated;
      });
      setError('');
    } catch (error) {
      setError(errorText(error));
    } finally {
      setReading('');
    }
  }
  return <section aria-label="站内公告">
    <div className="section-heading">
      <button disabled={loading} title="刷新公告" aria-label="刷新公告" onClick={() => void load()}><RefreshCw size={17} /></button>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {items.map(({ id, title, body, startsAt, readAt }) => <article className="announcement" key={id}>
      <h3>{title}</h3>
      <time dateTime={startsAt}>{new Date(startsAt).toLocaleString('zh-CN')}</time>
      <p>{body}</p>
      {readAt ? <span className="read"><Check size={16} /> 已读</span> :
        <button disabled={!!reading} onClick={() => void read(id)}><Check size={16} /> 确认已读</button>}
    </article>)}
    {loading ? <p role="status">正在加载…</p> : !items.length && <p className="muted">暂无公告。</p>}
    {cursor && <button disabled={loading} onClick={() => void load(cursor)}>加载更多</button>}
  </section>;
}

createRoot(document.getElementById('root')!).render(<App />);
