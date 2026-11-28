import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Check, CircleAlert, LogOut, Megaphone, MessageSquare, PanelLeft, Plus, RefreshCw, Send, Terminal } from 'lucide-react';
import { ApiError, requireOk, useConversations, type Api, type Request } from './conversations';
import { createAnnouncementsClient, type Announcement } from './features/announcements/index.mts';
import { Login } from './Login';
import { trackSessionActivity } from '../../session-activity';
import { AccountForm, selfServiceEnabled } from './account';
import '../../workspace.css';
import './styles.css';

type Model = { id: string; name: string; providerName: string };
const statusLabel = { queued: '排队中', generating: '生成中', completed: '已完成', failed: '生成失败' };
const errorText = (error: unknown) => error instanceof Error ? error.message : '请求失败';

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
      history.replaceState(null, '', '/');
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
      if (options?.body) headers.set('Content-Type', 'application/json');
      const response = await fetch(path, { ...options, headers });
      if (response.status === 401) void authFailed('登录已过期，请重新登录。');
      if (response.status === 403 &&
          (await response.clone().json().catch(() => undefined))?.error?.code === 'ACCOUNT_SUSPENDED') {
        void authFailed('当前账号已停用。');
      }
      return response;
    };
    const api: Api = async (path, options) => (await requireOk(await request(path, options))).json();
    return { request, api, announcements: createAnnouncementsClient(api) };
  }, [authFailed]);
  useEffect(() => trackSessionActivity(() => void authFailed('登录已过期，请重新登录。')), [authFailed]);
  const [selected, select] = useState('');
  const [models, setModels] = useState<Model[]>([]);
  const [modelId, setModel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState('');
  const [showAnnouncements, setShowAnnouncements] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyToggle = useRef<HTMLButtonElement>(null);
  const messageList = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const { list, detail, connection, error } = useConversations(api, request, selected);
  const generating = detail?.messages.some(({ status }) => status === 'queued' || status === 'generating');
  const canSend = !!(prompt.trim() && modelId && !generating && !sending);

  useLayoutEffect(() => { following.current = true; }, [selected]);
  useLayoutEffect(() => {
    const region = messageList.current;
    if (region && following.current) region.scrollTop = region.scrollHeight;
  }, [detail?.messages, showAnnouncements, showPassword]);

  function openConversation(id: string) {
    select(id);
    setShowAnnouncements(false);
    setHistoryOpen(false);
    if (historyOpen && historyToggle.current?.getClientRects().length) historyToggle.current.focus();
  }

  async function refreshModels() {
    const { models } = await api<{ models: Model[] }>('/v1/models');
    setModels(models);
    setModel((previous) => models.some(({ id }) => id === previous) ? previous : models[0]?.id ?? '');
  }
  useEffect(() => {
    void refreshModels().catch((error) => setFailure(errorText(error)));
  }, [api]);

  async function createConversation() {
    setCreating(true);
    setFailure('');
    try {
      const { id } = await api<{ id: string }>('/v1/conversations', {
        method: 'POST', body: JSON.stringify({ title: '新对话 · ' + new Date().toLocaleTimeString('zh-CN') }),
      });
      openConversation(id);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setCreating(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!detail || !canSend) return;
    setSending(true);
    setFailure('');
    try {
      await api(`/v1/conversations/${selected}/turns`, { method: 'POST',
        headers: { 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ content: prompt.trim(), modelId }) });
      setPrompt('');
    } catch (error) {
      setFailure(errorText(error));
      if (error instanceof ApiError && error.code === 'MODEL_NOT_FOUND') await refreshModels().catch(() => undefined);
    } finally {
      setSending(false);
    }
  }

  if (showPassword) return <AccountLayout>
    <AccountForm purpose="change" close={() => setShowPassword(false)} finished={(message) => void passwordChanged(message)} />
  </AccountLayout>;

  return <div className="workspace" data-history-open={historyOpen}>
    <div className="workspace-brand"><Brand /></div>
    <header className="top">
      <button ref={historyToggle} className="icon-button history-toggle" type="button" aria-label="会话列表"
        aria-controls="conversation-history" aria-expanded={historyOpen}
        onClick={() => setHistoryOpen((open) => !open)}><PanelLeft size={18} /></button>
      <h1 title={showAnnouncements ? undefined : detail?.conversation.title}>
        {showAnnouncements ? '站内公告' : detail?.conversation.title ?? '云端对话'}
      </h1>
      <div className="tools">
        {!showAnnouncements && <span className="sync-status" role="status" data-connected={connection === '实时同步'}>{connection}</span>}
        {selfServiceEnabled && <button onClick={() => setShowPassword(true)}>修改密码</button>}
        <button className="icon-button" aria-label="公告" title="公告" aria-pressed={showAnnouncements}
          onClick={() => { setHistoryOpen(false); setShowAnnouncements((value) => !value); }}>
          <Megaphone size={17} />
        </button>
        <button className="icon-button" aria-label="退出登录" title="退出登录" onClick={() => void signOut().catch((error) => setFailure(errorText(error)))}>
          <LogOut size={17} />
        </button>
      </div>
    </header>
    <aside id="conversation-history" className="sidebar" aria-label="对话列表" onKeyDown={(event) => {
      if (event.key === 'Escape' && historyOpen) {
        setHistoryOpen(false);
        historyToggle.current?.focus();
      }
    }}>
      <button className="new-chat" disabled={creating} onClick={() => void createConversation()}><Plus size={17} /> 新建对话</button>
      <p className="history-label">会话</p>
      <nav aria-label="云端对话">
        {list.map(({ id, title }) => <button key={id} aria-current={id === selected ? 'page' : undefined}
          title={title} onClick={() => { openConversation(id); setFailure(''); }}><MessageSquare size={16} /><span>{title}</span></button>)}
      </nav>
    </aside>
    <main className="main">
      {(failure || error) && <p role="alert" className="error workspace-error"><CircleAlert size={17} /> {failure || error}</p>}
      {showAnnouncements ? <div className="announcement-area"><Announcements client={announcements} /></div> : <>
        {detail ? <>
          <div className="message-scroll" ref={messageList} onScroll={(event) => {
            const region = event.currentTarget;
            following.current = region.scrollHeight - region.clientHeight - region.scrollTop < 48;
          }}>
            <div className="messages" aria-label="对话消息" role="log">
              {detail.messages.map(({ id, role, modelId, status, content }) =>
              <article key={id} className={role}>
                <header>{role === 'user' ? '你' : modelId}{status && <span className="message-status" data-status={status}>{statusLabel[status]}</span>}</header>
                <p>{content}</p>
              </article>)}
            </div>
          </div>
          <div className="composer-area">
          <form onSubmit={(event) => void submit(event)} className="composer">
            <div className="input-label">
              <label className="visually-hidden" htmlFor="conversation-message">消息</label>
              <textarea id="conversation-message" rows={3} placeholder="输入消息" value={prompt} onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }} />
            </div>
            <div className="composer-actions">
              <label className="visually-hidden" htmlFor="conversation-model">模型</label>
              <select id="conversation-model" value={modelId} onChange={(event) => setModel(event.target.value)}>
                {!models.length && <option value="">暂无可用模型</option>}
                {models.map(({ id, name, providerName }) => <option key={id} value={id}>{name} · {providerName}</option>)}
              </select>
              <button className="icon-button" type="button" aria-label="刷新模型目录" title="刷新模型目录"
                onClick={() => void refreshModels().then(() => setFailure('')).catch((error) => setFailure(errorText(error)))}>
                <RefreshCw size={17} />
              </button>
              <button className="primary send" disabled={!canSend}><Send size={16} /> 发送</button>
            </div>
          </form>
          </div>
        </> : <div className="empty-conversation">
          {selected ? <p role="status" className="muted">正在加载对话…</p> :
            <button className="primary" disabled={creating} onClick={() => void createConversation()}><Plus size={17} /> 开始新对话</button>}
        </div>}
      </>}
    </main>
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
