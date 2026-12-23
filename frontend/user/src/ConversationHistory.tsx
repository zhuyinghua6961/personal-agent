import { Folder, Plus, Settings2 } from 'lucide-react';
import type { CloudProject, ProjectDialog } from './CloudProjects';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, CircleAlert, CircleDashed, Ellipsis, Link2, LoaderCircle, MessageSquare, Pencil, Pin, PinOff, Save, Search, Sparkles, X } from 'lucide-react';
import type { Api, SearchHit, SearchPage, Summary } from './conversations';
import { bindDialogLightDismiss } from '../../dialog';
import { showToast } from '../../toast';

type Changes = Partial<Pick<Summary, 'title' | 'pinned' | 'archived'>>;
const activityLabels = { queued: '排队中', generating: '运行中', completed: '有新回复', failed: '执行失败' };
const resultTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});
type SearchState = {
  query: string;
  status: 'idle' | 'loading' | 'done' | 'error';
  items: SearchHit[];
  nextCursor: string | null;
  error: string;
  loadingMore: boolean;
  moreError: string;
};
const idleSearch: SearchState = { query: '', status: 'idle', items: [], nextCursor: null, error: '', loadingMore: false, moreError: '' };

function searchResultKey(item: SearchHit) {
  return `${item.type}:${item.conversationId}:${item.messageId ?? ''}`;
}

function searchResultHref(item: SearchHit) {
  const params = new URLSearchParams({ conversation: item.conversationId });
  if (item.type === 'message' && item.messageId) params.set('message', item.messageId);
  return '/?' + params.toString();
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function Highlight({ text, query }: { text: string; query: string }) {
  const terms = [...new Set(query.trim().split(/\s+/u).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!terms.length) return <>{text}</>;
  const pattern = new RegExp('(' + terms.map(escapeRegExp).join('|') + ')', 'giu');
  return <>{text.split(pattern).map((part, index) =>
    index % 2 === 1 ? <mark key={index}>{part}</mark> : part)}</>;
}

function resultTime(iso: string) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : resultTimeFormat.format(date);
}

function timeBucket(iso?: string): '今天' | '近 7 天' | '更早' {
  if (!iso) return '更早';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '更早';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= startOfToday) return '今天';
  if (ts >= startOfToday - 6 * 86_400_000) return '近 7 天';
  return '更早';
}

export function ConversationHistory({ list, projects, selected, disabled, api, open, newProjectConversation, showProjectDialog }: {
  list: Summary[]; projects: CloudProject[]; selected: string; disabled: boolean; api: Api;
  open: (id: string, messageId?: string) => void;
  newProjectConversation: (projectId: string) => void; showProjectDialog: (dialog: ProjectDialog, trigger?: HTMLElement) => void;
}) {
  const [showArchive, setShowArchive] = useState(false);
  const [projectScope, setProjectScope] = useState('');
  const scopeParameter = projectScope ? '&projectId=' + encodeURIComponent(projectScope) : '';
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState<SearchState>(idleSearch);
  const [searchRetry, setSearchRetry] = useState(0);
  const searchRequest = useRef<AbortController | null>(null);
  const searchMoreRequest = useRef<AbortController | null>(null);
  const searchVersion = useRef(0);
  const handledRetry = useRef(0);
  const [menu, setMenu] = useState('');
  const [renaming, setRenaming] = useState('');
  const [title, setTitle] = useState('');
  const [suggestion, setSuggestion] = useState('');
  const [suggestionStatus, setSuggestionStatus] = useState('');
  const suggestionRequest = useRef<AbortController>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const renameTrigger = useRef<HTMLButtonElement | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);

  useEffect(() => () => suggestionRequest.current?.abort(), []);

  const term = filter.trim();
  const archived = list.filter((item) => !item.projectId && item.archived);
  const pinned = list.filter((item) => !item.projectId && item.pinned && !item.archived);
  const recent = list.filter((item) => !item.projectId && !item.pinned && !item.archived);
  const groupedRecent = useMemo(() => {
    const order = ['今天', '近 7 天', '更早'] as const;
    const buckets = new Map<(typeof order)[number], Summary[]>();
    for (const item of recent) {
      const bucket = timeBucket(item.updatedAt);
      const arr = buckets.get(bucket) ?? [];
      arr.push(item);
      buckets.set(bucket, arr);
    }
    return order.filter((label) => buckets.has(label)).map((label) => [label, buckets.get(label)!] as const);
  }, [recent]);

  useEffect(() => {
    const query = term;
    const version = ++searchVersion.current;
    searchRequest.current?.abort();
    searchMoreRequest.current?.abort();
    searchRequest.current = null;
    searchMoreRequest.current = null;
    if (!query) {
      setSearch(idleSearch);
      return;
    }
    setMenu('');
    setSearch({ ...idleSearch, query, status: 'loading' });
    const delay = searchRetry !== handledRetry.current ? 0 : 250;
    handledRetry.current = searchRetry;
    const controller = new AbortController();
    searchRequest.current = controller;
    const timer = setTimeout(() => {
      void api<SearchPage>(`/v1/conversations/search?q=${encodeURIComponent(query)}&limit=20${scopeParameter}`, { signal: controller.signal })
        .then((page) => {
          if (controller.signal.aborted || searchVersion.current !== version) return;
          setSearch({ query, status: 'done', items: page.items, nextCursor: page.nextCursor, error: '', loadingMore: false, moreError: '' });
        })
        .catch((failure) => {
          if (controller.signal.aborted || searchVersion.current !== version) return;
          setSearch({
            query, status: 'error', items: [], nextCursor: null,
            error: failure instanceof Error ? failure.message : '搜索失败，请重试。', loadingMore: false, moreError: '',
          });
        });
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
      if (searchRequest.current === controller) searchRequest.current = null;
    };
  }, [api, term, searchRetry, scopeParameter]);

  useEffect(() => () => {
    searchRequest.current?.abort();
    searchMoreRequest.current?.abort();
  }, []);

  function retrySearch() {
    setSearchRetry((value) => value + 1);
  }

  function clearSearch() {
    setFilter('');
    requestAnimationFrame(() => searchInput.current?.focus());
  }

  async function loadMoreSearch() {
    const current = search;
    if (current.status !== 'done' || !current.nextCursor || current.loadingMore) return;
    const version = searchVersion.current;
    const query = current.query;
    const cursor = current.nextCursor;
    const controller = new AbortController();
    searchMoreRequest.current?.abort();
    searchMoreRequest.current = controller;
    setSearch((value) => value.query === query
      ? { ...value, loadingMore: true, moreError: '' }
      : value);
    try {
      const page = await api<SearchPage>(
        `/v1/conversations/search?q=${encodeURIComponent(query)}&limit=20&cursor=${encodeURIComponent(cursor)}${scopeParameter}`,
        { signal: controller.signal });
      if (controller.signal.aborted || searchVersion.current !== version) return;
      setSearch((value) => {
        if (value.query !== query || searchVersion.current !== version) return value;
        const existing = new Set(value.items.map(searchResultKey));
        return {
          ...value,
          items: [...value.items, ...page.items.filter((item) => !existing.has(searchResultKey(item)))],
          nextCursor: page.nextCursor,
          loadingMore: false,
          moreError: '',
        };
      });
    } catch (failure) {
      if (controller.signal.aborted || searchVersion.current !== version) return;
      setSearch((value) => value.query === query && searchVersion.current === version
        ? { ...value, loadingMore: false, moreError: failure instanceof Error ? failure.message : '无法加载更多结果，请重试。' }
        : value);
    } finally {
      if (searchMoreRequest.current === controller) searchMoreRequest.current = null;
    }
  }

  async function copySearchLink(href: string) {
    try {
      await navigator.clipboard.writeText(new URL(href, location.origin).href);
      showToast('定位链接已复制');
    } catch {
      showToast('复制失败，请手动复制链接', 'error');
    }
  }

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    return bindDialogLightDismiss(el, () => { if (!busy) el.close(); }, () => !busy);
  }, [busy]);

  async function update(id: string, changes: Changes) {
    setBusy(true);
    setError('');
    try {
      await api('/v1/conversations/' + id, { method: 'PATCH', body: JSON.stringify(changes) });
      setMenu('');
      if (dialog.current?.open) dialog.current.close();
      if (changes.title) showToast('对话标题已更新');
      else if (changes.pinned !== undefined) showToast(changes.pinned ? '已置顶对话' : '已取消置顶');
      else if (changes.archived !== undefined) showToast(changes.archived ? '已归档对话' : '已取消归档');
    } catch (error) {
      setError(error instanceof Error ? error.message : '无法保存对话，请重试。');
    } finally {
      setBusy(false);
    }
  }

  async function updateProjectReference(item: Summary) {
    setBusy(true);
    setError('');
    try {
      await api('/v1/conversations/' + item.id + '/project', { method: 'PUT', body: JSON.stringify({
        expectedProjectId: item.projectId, referenceEnabled: item.projectReferenceEnabled === false,
      }) });
      setMenu('');
      showToast(item.projectReferenceEnabled === false ? '已允许项目引用' : '已关闭项目引用');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法保存引用设置，请重试。');
    } finally { setBusy(false); }
  }

  function rename(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) {
      setError('请输入对话标题。');
      renameInput.current?.focus();
      return;
    }
    if (!busy) void update(renaming, { title: title.trim() });
  }

  function row(item: Summary) {
    const status = item.activeStatus ?? item.unreadResult?.status;
    const activity = status ? activityLabels[status] : undefined;
    const menuOpen = menu === item.id;
    return <div className="history-row" data-menu-open={menuOpen || undefined} key={item.id} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setMenu((current) => current === item.id ? '' : current);
    }} onKeyDown={(event) => {
      if (event.key !== 'Escape' || !menuOpen) return;
      event.stopPropagation();
      setMenu('');
      event.currentTarget.querySelector<HTMLButtonElement>('.history-actions-toggle')?.focus();
    }}>
      <button className="history-entry" aria-current={item.id === selected ? 'page' : undefined} type="button"
        title={activity ? `${item.title} · ${activity}` : item.title} aria-description={activity}
        disabled={disabled} onClick={() => { setMenu(''); open(item.id); }}>
        {item.pinned ? <Pin size={14} aria-hidden="true" /> : <MessageSquare size={15} aria-hidden="true" />}<span>{item.title}</span>
        <span className="history-activity" data-status={status} aria-hidden="true">
          {status === 'queued' && <CircleDashed size={14} />}
          {status === 'generating' && <LoaderCircle size={14} />}
          {status === 'failed' && <CircleAlert size={14} />}
        </span>
      </button>
      <button className="icon-button history-actions-toggle" type="button" aria-label={`对话操作：${item.title}`} title="对话操作"
        aria-expanded={menuOpen} aria-controls={'history-actions-' + item.id} onClick={() => {
          setError('');
          setMenu(menuOpen ? '' : item.id);
        }}><Ellipsis size={16} /></button>
      {menuOpen && <div className="history-actions" id={'history-actions-' + item.id} role="group" aria-label="对话操作">
        <button type="button" disabled={busy} onClick={(event) => {
          renameTrigger.current = event.currentTarget.closest('.history-row')?.querySelector<HTMLButtonElement>('.history-actions-toggle') ?? null;
          setRenaming(item.id);
          setTitle(item.title);
          setError('');
          setSuggestion('');
          setSuggestionStatus('正在拟写参考标题…');
          dialog.current?.showModal();
          renameInput.current?.focus();
          suggestionRequest.current?.abort();
          const controller = new AbortController();
          suggestionRequest.current = controller;
          void api<{ title: string }>('/v1/conversations/' + item.id + '/title-suggestion',
            { method: 'POST', signal: controller.signal }).then(({ title }) => {
            if (controller.signal.aborted) return;
            setSuggestion(title);
            setSuggestionStatus('');
          }).catch(() => {
            if (!controller.signal.aborted) setSuggestionStatus('暂无参考标题');
          });
        }}><Pencil size={14} aria-hidden="true" /> 重命名</button>
        {!item.archived && <button type="button" disabled={busy} onClick={() => void update(item.id, { pinned: !item.pinned })}>
          {item.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />} {item.pinned ? '取消置顶' : '置顶'}
        </button>}
        <button type="button" disabled={busy || !!item.activeStatus} onClick={(event) => {
          const trigger = event.currentTarget.closest('.history-row')?.querySelector<HTMLElement>('.history-actions-toggle');
          showProjectDialog({ kind: 'move', conversation: item }, trigger ?? undefined);
          setMenu('');
        }}><Folder size={14} aria-hidden="true" /> 移动会话</button>
        {item.projectId && <button type="button" disabled={busy} onClick={() => void updateProjectReference(item)}>
          {item.projectReferenceEnabled === false ? '允许项目引用' : '关闭项目引用'}
        </button>}
        <button type="button" disabled={busy} onClick={() => void update(item.id, { archived: !item.archived })}>
          {item.archived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />} {item.archived ? '取消归档' : '归档'}
        </button>
      </div>}
    </div>;
  }

  const currentSearch: SearchState = search.query === term
    ? search
    : term ? { ...idleSearch, query: term, status: 'loading' } : idleSearch;

  function searchRow(item: SearchHit) {
    const href = searchResultHref(item);
    return <div className="history-search-item" key={searchResultKey(item)}>
      <a className="history-search-link" href={href} aria-disabled={disabled || undefined} onClick={(event) => {
        if (disabled) {
          event.preventDefault();
          return;
        }
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        setMenu('');
        open(item.conversationId, item.type === 'message' ? item.messageId : undefined);
      }}>
        <span className="history-search-title"><Highlight text={item.conversationTitle} query={currentSearch.query} />
          {item.projectName && <span className="history-search-badge">{item.projectName}</span>}
          {item.conversationArchived && <span className="history-search-badge">已归档</span>}
        </span>
        {item.type === 'message' && <span className="history-search-snippet"><Highlight text={item.snippet} query={currentSearch.query} /></span>}
        <span className="history-search-meta">
          <span>{item.type === 'title' ? '标题匹配' : item.role === 'user' ? '你的提问' : '助手回答'}</span>
          <time dateTime={item.time}>{resultTime(item.time)}</time>
        </span>
      </a>
      {item.type === 'message' && item.messageId && <button type="button" className="icon-button history-search-copy"
        aria-label={`复制定位链接：${item.conversationTitle} · ${item.snippet.slice(0, 24)}`} title="复制定位链接"
        onClick={() => void copySearchLink(href)}><Link2 size={14} aria-hidden="true" /></button>}
    </div>;
  }

  return <>
    <div className="history-search">
      <Search size={14} className="history-search-icon" aria-hidden="true" />
      <input ref={searchInput} id="cloud-project-history-search" type="search" aria-label="搜索历史会话" placeholder={projectScope ? '搜索项目内对话…' : '搜索对话…'} value={filter}
        aria-busy={currentSearch.status === 'loading'}
        onChange={(event) => setFilter(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && filter) {
            event.preventDefault();
            event.stopPropagation();
            clearSearch();
          } else if (event.key === 'Enter' && term) {
            event.preventDefault();
            retrySearch();
          }
        }} />
      {filter && <button type="button" className="icon-button history-search-clear" aria-label="清除搜索"
        onClick={clearSearch}><X size={13} aria-hidden="true" /></button>}
    </div>
    {projectScope && <button type="button" className="history-schedules" onClick={() => setProjectScope('')}>
      搜索范围 · {projects.find(({ id }) => id === projectScope)?.name ?? '当前项目'} ×
    </button>}
    <div className="history-scroll">
      {term ? <section className="history-search-results" aria-label="对话搜索结果">
        {currentSearch.status === 'loading' && <p className="history-search-state" role="status">
          <LoaderCircle size={14} aria-hidden="true" /> 正在搜索…
        </p>}
        {currentSearch.status === 'error' && <div className="history-search-state history-search-error" role="alert">
          <p>{currentSearch.error}</p>
          <button type="button" onClick={retrySearch}>重试</button>
        </div>}
        {currentSearch.status === 'done' && currentSearch.items.length === 0 && <p className="history-empty muted" role="status">
          没有找到匹配的对话或消息
        </p>}
        {currentSearch.status === 'done' && currentSearch.items.length > 0 && <>
          <p className="history-search-summary" role="status">
            找到 {currentSearch.items.length} 条结果{currentSearch.nextCursor ? '，还有更多' : ''}
          </p>
          <nav aria-label="搜索结果列表">{currentSearch.items.map(searchRow)}</nav>
          {currentSearch.moreError && <div className="history-search-state history-search-error" role="alert">
            <p>{currentSearch.moreError}</p>
            <button type="button" onClick={() => void loadMoreSearch()}>重试</button>
          </div>}
          {currentSearch.nextCursor && <button type="button" className="history-search-more" disabled={currentSearch.loadingMore}
            onClick={() => void loadMoreSearch()}>
            {currentSearch.loadingMore ? <><LoaderCircle size={14} aria-hidden="true" /> 正在加载…</> : '加载更多'}
          </button>}
        </>}
      </section> : <>
        {error && !renaming && <p className="field-error" role="alert">{error}</p>}
        <section className="history-group cloud-projects" aria-label="项目">
          <div className="cloud-project-heading"><h2 className="history-label">项目</h2>
            <button type="button" className="icon-button" aria-label="新建项目" title="新建项目" disabled={disabled}
              onClick={() => showProjectDialog({ kind: 'settings' })}><Plus size={16} aria-hidden="true" /></button>
          </div>
          {projects.map((project) => {
            const expanded = projectScope === project.id;
            const members = list.filter((item) => item.projectId === project.id);
            return <div key={project.id} className="cloud-project-group">
              <div className="history-row">
                <button type="button" className="history-entry" aria-expanded={expanded} aria-controls={'cloud-project-' + project.id}
                  onClick={() => setProjectScope(expanded ? '' : project.id)}>
                  <Folder size={16} aria-hidden="true" /><span>{project.name}{project.archived ? '（已归档）' : ''}</span>
                </button>
                <button type="button" className="icon-button" aria-label={`项目设置：${project.name}`} disabled={disabled}
                  onClick={() => showProjectDialog({ kind: 'settings', project })}><Settings2 size={15} aria-hidden="true" /></button>
              </div>
              <div id={'cloud-project-' + project.id} hidden={!expanded} className="cloud-project-members">
                {!project.archived && <button type="button" className="history-schedules" disabled={disabled}
                  onClick={() => newProjectConversation(project.id)}><Plus size={15} /> 新建会话</button>}
                <button type="button" className="history-schedules" disabled={disabled}
                  onClick={() => showProjectDialog({ kind: 'memories', project })}>项目记忆</button>
                {members.map(row)}
              </div>
            </div>;
          })}
        </section>
        {pinned.length > 0 && <section className="history-group" aria-label="置顶">
          <h2 className="history-label">置顶</h2>
          <nav aria-label="置顶对话">{pinned.map(row)}</nav>
        </section>}
        <section className="history-group">
          <h2 className="history-label">独立会话</h2>
          <nav aria-label="云端对话">
            {groupedRecent.map(([bucket, items]) => <div className="history-bucket" key={bucket}>
              {groupedRecent.length > 1 && <span className="history-bucket-label">{bucket}</span>}
              {items.map(row)}
            </div>)}
          </nav>
          {recent.length === 0 && <p className="history-empty muted">暂无最近会话</p>}
        </section>
        <button className="history-archive-toggle" type="button" aria-expanded={showArchive} aria-controls="archived-conversations"
          onClick={() => { setMenu(''); setShowArchive(!showArchive); }}>
          {showArchive ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Archive size={14} /> 已归档{archived.length > 0 ? ` (${archived.length})` : ''}
        </button>
        <nav id="archived-conversations" aria-label="已归档对话" hidden={!showArchive}>
          {archived.map(row)}
          {!archived.length && <p className="muted history-label">暂无已归档对话。</p>}
        </nav>
      </>}
      <dialog ref={dialog} className="profile-dialog" aria-labelledby="rename-title"
        onKeyDown={(event) => event.stopPropagation()} onCancel={(event) => { if (busy) event.preventDefault(); }}
        onClose={() => {
          suggestionRequest.current?.abort();
          setRenaming('');
          setError('');
          (renameTrigger.current?.isConnected ? renameTrigger.current : searchInput.current)?.focus({ preventScroll: true });
          renameTrigger.current = null;
        }}>
        <div className="profile-heading">
          <h2 id="rename-title" className="dialog-title-with-icon"><Pencil size={17} aria-hidden="true" /><span>重命名对话</span></h2>
          <button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={() => dialog.current?.close()}><X size={18} /></button>
        </div>
        <form className="account-form rename-form" onSubmit={rename}>
          <label>对话标题<input ref={renameInput} name="title" autoComplete="off" value={title} maxLength={200} disabled={busy} aria-invalid={!!error}
            onChange={(event) => { setTitle(event.target.value); setError(''); }} /></label>
          {suggestionStatus && <small className="muted" role="status">{suggestionStatus}</small>}
          {suggestion && <div className="title-suggestion"><small className="muted"><Sparkles size={13} aria-hidden="true" /> 参考标题</small>
            <button type="button" disabled={busy} onClick={() => { setTitle(suggestion); setError(''); renameInput.current?.focus(); }}>
              {suggestion}
            </button>
          </div>}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="confirm-actions">
            <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
            <button className="primary" disabled={busy}><Save size={15} aria-hidden="true" /> 保存</button>
          </div>
        </form>
      </dialog>
    </div>
  </>;
}
