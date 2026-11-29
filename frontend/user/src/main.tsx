import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Archive, Check, CircleAlert, Globe, Megaphone, PanelLeft, PanelRight, Paperclip, Plus, RefreshCw, Send, Terminal, X } from 'lucide-react';
import { ApiError, requireOk, useConversations, type Api, type Request } from './conversations';
import { createAnnouncementsClient, type Announcement } from './features/announcements/index.mts';
import { Login } from './Login';
import { trackSessionActivity } from '../../session-activity';
import { AccountForm, selfServiceEnabled } from './account';
import { AccountMenu } from './Profile';
import { ConversationSidebar } from './ConversationSidebar';
import { readDocumentLocation } from './DocumentPreview';
import { ConversationHistory } from './ConversationHistory';
import { SidebarResize, useSidebarWidths } from './SidebarResize';
import { TurnProcess } from './TurnProcess';
import { AnswerMarkdown } from './AnswerMarkdown';
import { useDraftAttachments } from './useDraftAttachments';
import '../../workspace.css';
import './styles.css';

type Model = { id: string; name: string; providerName: string; webTools?: boolean; thinking?: { protocol: string; modes: string[]; efforts?: string[]; defaultMode?: string; defaultEffort?: string } };
const webAction = { search: '网页搜索', read_link: '读取链接', open_page: '打开搜索结果', find_in_page: '在网页中查找' } as Record<string, string>;
const modeLabel: Record<string, string> = { default: '默认', enabled: '开启', disabled: '关闭' };
const errorText = (error: unknown) => error instanceof Error ? error.message : '请求失败';
const drawerQuery = '(max-width: 920px)';

const publicAccountPurpose = selfServiceEnabled && ({ '/register': 'register', '/forgot-password': 'reset' } as const)
  [location.pathname as '/register' | '/forgot-password'];

function Brand() {
  return <div className="brand"><span className="workspace-mark" aria-hidden="true"><Terminal size={17} /></span><strong>Personal Agent</strong></div>;
}

function AccountLayout({ children }: { children: ReactNode }) {
  return <main className="login"><header className="login-brand"><Brand /></header><div className="login-content">{children}</div></main>;
}

function App() {
  const [user, setUser] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [accountNotice, setAccountNotice] = useState(sessionStorage.getItem('personal-agent:account-notice') ??
    (new URLSearchParams(location.search).has('passwordUpdated') ? '密码已更新，请重新登录。' : ''));
  useEffect(() => {
    sessionStorage.removeItem('personal-agent:account-notice');
    if (publicAccountPurpose) return;
    const target = new URLSearchParams(location.search).get('adminPath');
    const params = new URLSearchParams(target ? { adminPath: target } : {});
    void fetch('/v1/session/destination?' + params, { cache: 'no-store', redirect: 'error' })
      .then(async (response) => {
        if (response.ok) {
          const { path } = await response.json();
          if (path.startsWith('/admin/')) {
            location.replace(path);
            return;
          }
          if (target) history.replaceState(null, '', '/');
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

  if (publicAccountPurpose) return <AccountLayout>
    <AccountForm purpose={publicAccountPurpose} finished={(message) => {
      sessionStorage.setItem('personal-agent:account-notice', message);
      location.replace('/');
    }} />
  </AccountLayout>;
  if (user) return <Workspace authFailed={clearSession} passwordChanged={passwordChanged} signOut={async () => {
    const response = await fetch('/v1/session/logout', { method: 'POST' });
    if (!response.ok) throw new Error('退出失败，请重试。');
    await clearSession();
  }} />;
  return <AccountLayout>
    <h1>登录</h1>
    {loading ? <p role="status">正在验证登录…</p> : <Login signedIn={() => {
      if (!readDocumentLocation()) history.replaceState(null, '', '/');
      setError('');
      setAccountNotice('');
      setUser(true);
    }} />}
    {error && <p role="alert" className="error"><CircleAlert size={17} /> {error}</p>}
    {!loading && accountNotice && <p role="status" className="account-notice">{accountNotice}</p>}
    {selfServiceEnabled && !loading && <nav className="account-actions" aria-label="账号">
      <a href="/register">注册账号</a><a href="/forgot-password">忘记密码</a>
    </nav>}
  </AccountLayout>;
}

function Workspace({ signOut, authFailed, passwordChanged }: {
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
  const [documentTarget, setDocumentTarget] = useState(readDocumentLocation);
  const [selected, select] = useState(documentTarget?.conversation ?? '');
  const [models, setModels] = useState<Model[]>([]);
  const [modelId, setModel] = useState('');
  const [webEnabled, setWebEnabled] = useState(false);
  const currentModel = models.find(({ id }) => id === modelId);
  const webAvailable = !!currentModel?.webTools;
  const currentThinking = currentModel?.thinking;
  const thinking = !webEnabled || currentThinking?.protocol === 'deepseek' ? currentThinking : undefined;
  const [thinkingMode, setThinkingMode] = useState('default');
  const [thinkingEffort, setThinkingEffort] = useState('');
  const mode = thinking?.modes.includes(thinkingMode) ? thinkingMode : 'default';
  const strengthAvailable = !!thinking?.efforts?.length && mode !== 'disabled' &&
    (mode !== 'default' || thinking?.defaultMode !== 'disabled');
  const effort = strengthAvailable && thinking?.efforts?.includes(thinkingEffort) ? thinkingEffort : '';
  const drafts = useDraftAttachments(api);
  const picker = useRef<HTMLInputElement>(null);
  const widths = useSidebarWidths();
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const pendingSubmission = useRef<{ body: string; key: string } | null>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const [failure, setFailure] = useState('');
  const [showAnnouncements, setShowAnnouncements] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [narrow, setNarrow] = useState(() => matchMedia(drawerQuery).matches);
  const [detailsOpen, setDetailsOpen] = useState(!narrow || !!documentTarget);
  const [highlighted, setHighlighted] = useState('');
  const historyToggle = useRef<HTMLButtonElement>(null);
  const historyClose = useRef<HTMLButtonElement>(null);
  const detailsToggle = useRef<HTMLButtonElement>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const locateFrame = useRef(0);
  const messageList = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const { list, detail, detailError, connection, error } = useConversations(api, request, selected);
  const generating = detail?.messages.some(({ status }) => status === 'queued' || status === 'generating');
  const canSend = !!(prompt.trim() && modelId && !generating && !sending && drafts.files.every(({ remote }) => remote));

  useLayoutEffect(() => { following.current = true; }, [selected]);
  useEffect(() => {
    const viewport = matchMedia(drawerQuery);
    function resized() {
      setNarrow(viewport.matches);
      setHistoryOpen(false);
      setDetailsOpen(!viewport.matches);
    }
    viewport.addEventListener('change', resized);
    return () => viewport.removeEventListener('change', resized);
  }, []);
  useEffect(() => {
    if (narrow && historyOpen) historyClose.current?.focus();
    if (narrow && detailsOpen && !showAnnouncements) {
      document.querySelector<HTMLButtonElement>('#conversation-sidebar [aria-selected="true"]')?.focus();
    }
  }, [narrow, historyOpen, detailsOpen, showAnnouncements]);
  useEffect(() => () => {
    clearTimeout(highlightTimer.current);
    cancelAnimationFrame(locateFrame.current);
  }, []);
  useLayoutEffect(() => {
    const region = messageList.current;
    if (region && following.current) region.scrollTop = region.scrollHeight;
  }, [detail?.messages, showAnnouncements, showPassword]);

  function openConversation(id: string) {
    if (inFlight.current) return;
    if (documentTarget && documentTarget.conversation !== id) {
      setDocumentTarget(undefined);
      const url = new URL(location.href);
      for (const key of ['conversation', 'attachment', 'source']) url.searchParams.delete(key);
      history.replaceState(null, '', url);
    }
    if (id !== selected || !id) {
      pendingSubmission.current = null;
      setPrompt('');
      setWebEnabled(false);
      drafts.clear(true);
    }
    select(id);
    setHighlighted('');
    setShowAnnouncements(false);
    setHistoryOpen(false);
    if (!id) requestAnimationFrame(() => composer.current?.focus());
    else if (historyOpen && historyToggle.current?.getClientRects().length) historyToggle.current.focus();
  }

  function closeHistory() {
    setHistoryOpen(false);
    historyToggle.current?.focus();
  }

  function closeDetails() {
    setDetailsOpen(false);
    detailsToggle.current?.focus();
  }

  function locateMessage(id: string) {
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
  }

  async function refreshModels() {
    const { models } = await api<{ models: Model[] }>('/v1/models');
    setModels(models);
    if (!models.some(({ id }) => id === modelId)) {
      setModel(models[0]?.id ?? '');
      setWebEnabled(false);
      setThinkingMode('default');
      setThinkingEffort('');
    }
  }
  useEffect(() => {
    void refreshModels().catch((error) => setFailure(errorText(error)));
  }, [api]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if ((selected && !detail) || !canSend || inFlight.current) return;
    await enqueue(prompt.trim(), drafts.files.flatMap(({ remote }) => remote ? [remote] : []));
  }

  async function retryTurn(turnId: string) {
    if (!selected || !modelId || generating || sending || inFlight.current) return;
    const query = detail?.messages.find((message) => message.turnId === turnId && message.role === 'user');
    if (query) await enqueue(query.content, query.attachments?.map(({ id }) => id) ?? [], turnId);
  }

  async function enqueue(content: string, attachmentIds: string[], retryOf?: string) {
    const body = JSON.stringify({ content, modelId, webEnabled: webAvailable && webEnabled,
      thinkingMode: mode !== 'default' ? mode : undefined, thinkingEffort: effort || undefined, attachmentIds, retryOf });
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
      pendingSubmission.current = null;
      if (!retryOf) {
        setPrompt('');
        setWebEnabled(false);
        drafts.clear(false);
      }
    } catch (error) {
      setFailure(error instanceof ApiError ? error.message : '发送未获确认，请重试。');
      if (error instanceof ApiError && error.code === 'MODEL_NOT_FOUND') await refreshModels().catch(() => undefined);
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  if (showPassword) return <AccountLayout>
    <AccountForm purpose="change" close={() => setShowPassword(false)} finished={(message) => void passwordChanged(message)} />
  </AccountLayout>;

  const sidebarVisible = detailsOpen && !showAnnouncements;
  return <div className="workspace" data-history-open={historyOpen} data-details-open={sidebarVisible}
    style={{ '--left-width': widths.left + 'px', '--right-width': widths.right + 'px' } as CSSProperties}>
    <div className="workspace-brand"><Brand /></div>
    <header className="top">
      <button ref={historyToggle} className="icon-button history-toggle" type="button" aria-label="会话列表"
        aria-controls="conversation-history" aria-expanded={historyOpen}
        onClick={() => { setHistoryOpen(!historyOpen); setDetailsOpen(false); }}><PanelLeft size={18} /></button>
      <h1 title={showAnnouncements ? undefined : detail?.conversation.title}>
        {showAnnouncements ? '站内公告' : detail?.conversation.title ?? (selected ? '云端对话' : '新对话')}
      </h1>
      <div className="tools">
        {!showAnnouncements && detail?.conversation.archived && <span className="archived-status" role="status">
          <Archive size={14} /> 已归档
        </span>}
        {!showAnnouncements && <span className="sync-status" role="status" data-connected={connection === '实时同步'}>{connection}</span>}
        <button className="icon-button" aria-label="公告" title="公告" aria-pressed={showAnnouncements}
          onClick={() => { setHistoryOpen(false); setShowAnnouncements((value) => !value); }}>
          <Megaphone size={17} />
        </button>
        {!showAnnouncements && <button ref={detailsToggle} className="icon-button" type="button" aria-label="对话侧栏" title="对话侧栏"
          aria-controls="conversation-sidebar" aria-expanded={sidebarVisible}
          onClick={() => { setDetailsOpen(!detailsOpen); setHistoryOpen(false); }}><PanelRight size={18} /></button>}
      </div>
    </header>
    <aside id="conversation-history" className="sidebar" aria-label="对话列表" onKeyDown={(event) => {
      if (event.key === 'Escape' && historyOpen) closeHistory();
    }}>
      <div className="drawer-history-heading">
        <Brand />
        <button ref={historyClose} className="icon-button" type="button" aria-label="收起会话列表" onClick={closeHistory}><X size={18} /></button>
      </div>
      <button className="new-chat" disabled={sending} onClick={() => { setFailure(''); openConversation(''); }}><Plus size={17} /> 新建对话</button>
      <ConversationHistory list={list} selected={selected} disabled={sending} api={api}
        open={(id) => { setFailure(''); openConversation(id); }} />
      <AccountMenu api={api} signOut={signOut} changePassword={() => setShowPassword(true)} />
    </aside>
    {!narrow && <SidebarResize side="left" width={widths.left} maximum={widths.limit('left')} change={(width) => widths.set('left', width)} />}
    {!narrow && sidebarVisible && <SidebarResize side="right" width={widths.right} maximum={widths.limit('right')} change={(width) => widths.set('right', width)} />}
    <main className="main" inert={narrow && (historyOpen || sidebarVisible)}>
      {(failure || error) && <p role="alert" className="error workspace-error"><CircleAlert size={17} /> {failure || error}</p>}
      {showAnnouncements ? <div className="announcement-area"><Announcements client={announcements} /></div> : <>
        {detail || !selected ? <>
          <div className="message-scroll" ref={messageList} onScroll={(event) => {
            const region = event.currentTarget;
            following.current = region.scrollHeight - region.clientHeight - region.scrollTop < 48;
          }}>
            <div className="messages" aria-label="对话消息" role="log">
              {detail?.messages.map((message) => {
                const { id, role, status, content, error, web, attachments } = message;
                return <article key={id} id={'message-' + id} tabIndex={-1} className={role} data-highlighted={highlighted === id}>
                {role === 'assistant' && <TurnProcess message={message} />}
                {role === 'user' && !!attachments?.length && <ul className="message-attachments" aria-label="本轮附件">
                  {attachments.map(({ id: fileId, name, previewable }) => <li key={fileId}>
                    <a href={previewable ? `/?conversation=${selected}&attachment=${fileId}` : `/v1/conversations/${selected}/files/${fileId}`} target="_blank" rel="noopener noreferrer">
                      <Paperclip size={15} aria-hidden="true" />{name}
                    </a>
                  </li>)}
                </ul>}
                {content && (role === 'assistant' ? <AnswerMarkdown content={content} /> : <p>{content}</p>)}
                {web && (web.calls.length > 0 || web.sources.length > 0) && <div className="web-activity">
                  {web.calls.length > 0 && <ul aria-label="联网工具">{web.calls.map(({ id, action, status: state }) =>
                    <li key={id}>{webAction[action] ?? action} · {state === 'completed' ? '已完成' :
                      state === 'failed' || status === 'failed' ? '失败' : '进行中'}</li>)}</ul>}
                  {web.sources.length > 0 && <ol aria-label="来源">{web.sources.map(({ url, title, citations }) =>
                    /^https?:\/\//i.test(url) && <li key={url}><a href={url} target="_blank" rel="noopener noreferrer">{title}</a>
                      {citations?.length ? <small className="muted"> · 引用</small> : null}</li>)}</ol>}
                </div>}
                {error && <p className="message-status" data-status="failed">{error.message}</p>}
                {status === 'failed' && <button type="button" disabled={!modelId || generating || sending}
                  title="使用输入框当前选定的模型和设置" onClick={() => void retryTurn(message.turnId)}>重试本轮</button>}
              </article>; })}
            </div>
          </div>
          <div className="composer-area">
          <form onSubmit={(event) => void submit(event)} className="composer">
            <div className="input-label">
              <label className="visually-hidden" htmlFor="conversation-message">消息</label>
              <textarea ref={composer} id="conversation-message" rows={3} placeholder="输入消息" value={prompt} readOnly={sending}
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }} />
            </div>
            {drafts.files.length > 0 && <ul className="draft-attachments" aria-label="待发送附件">
              {drafts.files.map((draft) => <li key={draft.key}>
                <Paperclip size={15} /><span title={draft.file.name}>{draft.file.name}</span>
                {draft.error ? <><small className="field-error">{draft.error}</small>
                  <button type="button" disabled={sending} onClick={() => void drafts.upload(draft)}>重试上传</button></>
                  : <small className="muted" role="status">{draft.remote ? '待发送' : '上传中…'}</small>}
                <button type="button" className="icon-button" disabled={sending} aria-label={`移除 ${draft.file.name}`}
                  onClick={() => drafts.remove(draft)}><X size={15} /></button>
              </li>)}
            </ul>}
            <div className="composer-actions">
              <input ref={picker} type="file" multiple hidden aria-label="选择附件" onChange={(event) => {
                if (event.target.files?.length) drafts.add(event.target.files);
                event.target.value = '';
              }} />
              <button type="button" className="icon-button" disabled={sending || drafts.files.length >= 8}
                aria-label="添加附件" title="添加附件" onClick={() => picker.current?.click()}><Plus size={18} /></button>
              <button type="button" className="icon-button web-toggle" disabled={!webAvailable || sending}
                aria-label="本轮联网" aria-pressed={webAvailable && webEnabled}
                title={webAvailable ? '本轮联网' : '当前模型未配置联网'}
                onClick={() => {
                  if (currentThinking?.protocol !== 'deepseek') { setThinkingMode('default'); setThinkingEffort(''); }
                  setWebEnabled((enabled) => !enabled);
                }}><Globe size={17} /></button>
              <label className="visually-hidden" htmlFor="conversation-model">模型</label>
              <select id="conversation-model" value={modelId} disabled={sending} onChange={(event) => {
                setModel(event.target.value);
                setWebEnabled(false);
                setThinkingMode('default');
                setThinkingEffort('');
              }}>
                {!models.length && <option value="">暂无可用模型</option>}
                {models.map(({ id, name, providerName }) => <option key={id} value={id}>{name} · {providerName}</option>)}
              </select>
              {thinking && <select aria-label="本轮思考" value={mode} disabled={sending} onChange={(event) => {
                setThinkingMode(event.target.value);
                setThinkingEffort('');
              }}>
                <option value="default">思考 · 默认</option>
                {thinking.modes.map((value) => <option key={value} value={value}>思考 · {modeLabel[value]}</option>)}
              </select>}
              {strengthAvailable && <select aria-label="推理强度" value={effort} disabled={sending} onChange={(event) => setThinkingEffort(event.target.value)}>
                <option value="">强度 · 默认</option>
                {thinking?.efforts?.map((value) => <option key={value} value={value}>强度 · {value}</option>)}
              </select>}
              <button className="icon-button" type="button" aria-label="刷新模型目录" title="刷新模型目录"
                onClick={() => void refreshModels().then(() => setFailure('')).catch((error) => setFailure(errorText(error)))}>
                <RefreshCw size={17} />
              </button>
              <button className="primary send" disabled={!canSend}><Send size={16} /> 发送</button>
            </div>
          </form>
          </div>
        </> : <div className="empty-conversation">
          <p role={detailError ? 'alert' : 'status'} className={detailError ? 'error' : 'muted'}>{detailError || '正在加载对话…'}</p>
        </div>}
      </>}
    </main>
    <div className="drawer-backdrop" aria-hidden="true" onClick={() => historyOpen ? closeHistory() : closeDetails()} />
    <ConversationSidebar selected={selected} api={api} messages={detail?.messages} error={detailError}
      hidden={!sidebarVisible} close={closeDetails} locate={locateMessage} documentTarget={documentTarget} />
  </div>;
}

function Announcements({ client }: { client: ReturnType<typeof createAnnouncementsClient> }) {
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
      setItems((previous) => after ? [...previous, ...page.items.filter(({ id }) => !previous.some((item) => item.id === id))] : page.items);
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
      setItems((previous) => previous.map((item) => item.id === id ? { ...item, readAt } : item));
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
