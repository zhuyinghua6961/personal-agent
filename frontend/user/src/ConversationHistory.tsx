import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, CircleAlert, CircleDashed, Ellipsis, LoaderCircle, MessageSquare, Pencil, Pin, PinOff, Save, Search, Sparkles, X } from 'lucide-react';
import type { Api, Summary } from './conversations';
import { bindDialogLightDismiss } from '../../dialog';
import { showToast } from '../../toast';

type Changes = Partial<Pick<Summary, 'title' | 'pinned' | 'archived'>>;
const activityLabels = { queued: '排队中', generating: '运行中', completed: '有新回复', failed: '执行失败' };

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

export function ConversationHistory({ list, selected, disabled, api, open }: {
  list: Summary[]; selected: string; disabled: boolean; api: Api; open: (id: string) => void;
}) {
  const [showArchive, setShowArchive] = useState(false);
  const [filter, setFilter] = useState('');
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

  const term = filter.trim().toLocaleLowerCase();
  const filtered = useMemo(() => (term ? list.filter((item) => item.title.toLocaleLowerCase().includes(term)) : list), [list, term]);
  const archived = filtered.filter((item) => item.archived);
  const pinned = filtered.filter((item) => item.pinned && !item.archived);
  const recent = filtered.filter((item) => !item.pinned && !item.archived);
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
        <button type="button" disabled={busy} onClick={() => void update(item.id, { archived: !item.archived })}>
          {item.archived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />} {item.archived ? '取消归档' : '归档'}
        </button>
      </div>}
    </div>;
  }

  return <>
    <div className="history-search">
      <Search size={14} className="history-search-icon" aria-hidden="true" />
      <input ref={searchInput} type="search" aria-label="搜索历史会话" placeholder="搜索对话…" value={filter}
        onChange={(event) => setFilter(event.target.value)} />
      {filter && <button type="button" className="icon-button history-search-clear" aria-label="清除搜索"
        onClick={() => setFilter('')}><X size={13} aria-hidden="true" /></button>}
    </div>
    <div className="history-scroll">
      {error && !renaming && <p className="field-error" role="alert">{error}</p>}
      {pinned.length > 0 && <section className="history-group" aria-label="置顶">
        <h2 className="history-label">置顶</h2>
        <nav aria-label="置顶对话">{pinned.map(row)}</nav>
      </section>}
      <section className="history-group">
        <h2 className="history-label">会话</h2>
        <nav aria-label="云端对话">
          {groupedRecent.map(([bucket, items]) => <div className="history-bucket" key={bucket}>
            {groupedRecent.length > 1 && <span className="history-bucket-label">{bucket}</span>}
            {items.map(row)}
          </div>)}
        </nav>
        {recent.length === 0 && <p className="history-empty muted">{term ? '没有匹配的会话' : '暂无最近会话'}</p>}
      </section>
      <button className="history-archive-toggle" type="button" aria-expanded={showArchive || (!!term && archived.length > 0)} aria-controls="archived-conversations"
        onClick={() => { setMenu(''); setShowArchive(!showArchive); }}>
        {(showArchive || (!!term && archived.length > 0)) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Archive size={14} /> 已归档{archived.length > 0 ? ` (${archived.length})` : ''}
      </button>
      <nav id="archived-conversations" aria-label="已归档对话" hidden={!showArchive && !(!!term && archived.length > 0)}>
        {archived.map(row)}
        {!archived.length && <p className="muted history-label">暂无已归档对话。</p>}
      </nav>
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
