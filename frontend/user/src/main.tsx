import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Check, CircleAlert, LogIn, LogOut, Megaphone, MessageSquare, Plus, RefreshCw, Send } from 'lucide-react';
import type { User } from 'oidc-client-ts';
import { ApiError, requireOk, useConversations, type Api, type Request } from './conversations';
import { createAnnouncementsClient, type Announcement } from './features/announcements/index.mts';
import { callbackPath, manager } from './session';
import './styles.css';

type Model = { id: string; name: string; providerName: string };
const statusLabel = { queued: '排队中', generating: '生成中', completed: '已完成', failed: '生成失败' };
const errorText = (error: unknown) => error instanceof Error ? error.message : '请求失败';

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    const session = manager;
    if (!session) {
      setError('缺少身份服务配置。');
      setLoading(false);
      return;
    }
    const callback = location.pathname === callbackPath;
    const onExpired = () => {
      void session.removeUser();
      setUser(null);
      setError('登录已过期，请重新登录。');
    };
    session.events.addAccessTokenExpired(onExpired);
    void (callback ? session.signinRedirectCallback() : session.getUser()).then((current) => {
      if (current?.expired) onExpired();
      else setUser(current);
    }).catch(() => setError('登录失败，请重试。')).finally(() => {
      if (callback) history.replaceState(null, '', '/');
      setLoading(false);
    });
    return () => session.events.removeAccessTokenExpired(onExpired);
  }, []);

  if (user) return <Workspace token={user.access_token} signOut={async () => {
    await manager?.removeUser();
    setUser(null);
    setError('');
  }} />;
  return <main className="login">
    <h1>Personal Agent</h1>
    {loading ? <p role="status">正在验证登录…</p> : <button className="primary" disabled={!manager}
      onClick={() => void manager?.signinRedirect().catch(() => setError('无法打开身份服务。'))}>
      <LogIn size={17} /> 通过身份服务登录
    </button>}
    {error && <p role="alert" className="error"><CircleAlert size={17} /> {error}</p>}
  </main>;
}

function Workspace({ token, signOut }: { token: string; signOut: () => Promise<void> }) {
  const { request, api, announcements } = useMemo(() => {
    const request: Request = (path, options) => {
      const headers = new Headers(options?.headers);
      headers.set('Authorization', 'Bearer ' + token);
      if (options?.body) headers.set('Content-Type', 'application/json');
      return fetch(path, { ...options, headers });
    };
    const api: Api = async (path, options) => (await requireOk(await request(path, options))).json();
    return { request, api, announcements: createAnnouncementsClient(api) };
  }, [token]);
  const [selected, select] = useState('');
  const [models, setModels] = useState<Model[]>([]);
  const [modelId, setModel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState('');
  const [showAnnouncements, setShowAnnouncements] = useState(false);
  const { list, detail, connection, error } = useConversations(api, request, selected);
  const generating = detail?.messages.some(({ status }) => status === 'queued' || status === 'generating');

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
      select(id);
      setShowAnnouncements(false);
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setCreating(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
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

  return <div className="workspace">
    <header className="top"><h1>Personal Agent</h1>
      <div className="tools">
        <button aria-pressed={showAnnouncements} onClick={() => setShowAnnouncements((value) => !value)}>
          <Megaphone size={17} /> 公告
        </button>
        <button aria-label="退出登录" title="退出登录" onClick={() => void signOut().catch((error) => setFailure(errorText(error)))}>
          <LogOut size={17} />
        </button>
      </div>
    </header>
    <aside className="sidebar" aria-label="对话列表">
      <button className="primary" disabled={creating} onClick={() => void createConversation()}><Plus size={17} /> 新建对话</button>
      <nav aria-label="云端对话">
        {list.map(({ id, title }) => <button key={id} aria-current={id === selected ? 'page' : undefined}
          onClick={() => { select(id); setShowAnnouncements(false); setFailure(''); }}><MessageSquare size={16} />{title}</button>)}
      </nav>
    </aside>
    <main className="main">
      {(failure || error) && <p role="alert" className="error"><CircleAlert size={17} /> {failure || error}</p>}
      {showAnnouncements ? <Announcements client={announcements} /> : <>
        <div className="section-heading">
          <h2>{detail?.conversation.title ?? '云端对话'}</h2>
          <span role="status">{connection}</span>
        </div>
        {detail ? <>
          <div className="messages" aria-label="对话消息" role="log">
            {detail.messages.map(({ id, role, modelId, status, content }) =>
              <article key={id} className={role}>
                <header>{role === 'user' ? '你' : modelId}{status && <span>{statusLabel[status]}</span>}</header>
                <p>{content}</p>
              </article>)}
          </div>
          <form onSubmit={(event) => void submit(event)} className="composer">
            <div className="tools">
              <label htmlFor="conversation-model">模型</label>
              <select id="conversation-model" value={modelId} onChange={(event) => setModel(event.target.value)}>
                {!models.length && <option value="">暂无可用模型</option>}
                {models.map(({ id, name, providerName }) => <option key={id} value={id}>{name} · {providerName}</option>)}
              </select>
              <button type="button" aria-label="刷新模型目录" title="刷新模型目录"
                onClick={() => void refreshModels().then(() => setFailure('')).catch((error) => setFailure(errorText(error)))}>
                <RefreshCw size={17} />
              </button>
            </div>
            <label className="input-label">消息<textarea rows={3} value={prompt} onChange={(event) => setPrompt(event.target.value)} /></label>
            <button className="primary" disabled={!prompt.trim() || !modelId || generating || sending}><Send size={17} /> 发送</button>
          </form>
        </> : <p className="muted">{selected ? '正在加载对话…' : '选择现有对话，或新建对话。'}</p>}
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
    <div className="section-heading"><h2>站内公告</h2>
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
