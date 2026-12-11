import { useRef, useState, type FormEvent } from 'react';
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, CircleAlert, CircleDashed, Ellipsis, LoaderCircle, MessageSquare, Pencil, Pin, PinOff } from 'lucide-react';
import type { Api, Summary } from './conversations';

type Changes = Partial<Pick<Summary, 'title' | 'pinned' | 'archived'>>;
const activityLabels = { queued: '排队中', generating: '运行中', completed: '有新回复', failed: '执行失败' };

export function ConversationHistory({ list, selected, disabled, api, open }: {
  list: Summary[]; selected: string; disabled: boolean; api: Api; open: (id: string) => void;
}) {
  const [showArchive, setShowArchive] = useState(false);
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
  const archived = list.filter((item) => item.archived);
  const pinned = list.filter((item) => item.pinned && !item.archived);
  const recent = list.filter((item) => !item.pinned && !item.archived);

  async function update(id: string, changes: Changes) {
    setBusy(true);
    setError('');
    try {
      await api('/v1/conversations/' + id, { method: 'PATCH', body: JSON.stringify(changes) });
      setMenu('');
      if (dialog.current?.open) dialog.current.close();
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
    return <div className="history-row" key={item.id} onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setMenu((current) => current === item.id ? '' : current);
    }} onKeyDown={(event) => {
      if (event.key !== 'Escape' || menu !== item.id) return;
      event.stopPropagation();
      setMenu('');
      event.currentTarget.querySelector<HTMLButtonElement>('.history-actions-toggle')?.focus();
    }}>
      <button className="history-entry" aria-current={item.id === selected ? 'page' : undefined} type="button"
        title={activity ? `${item.title} · ${activity}` : item.title} aria-description={activity}
        disabled={disabled} onClick={() => { setMenu(''); open(item.id); }}>
        {item.pinned ? <Pin size={15} /> : <MessageSquare size={16} />}<span>{item.title}</span>
        <span className="history-activity" data-status={status} aria-hidden="true">
          {status === 'queued' && <CircleDashed size={14} />}
          {status === 'generating' && <LoaderCircle size={14} />}
          {status === 'failed' && <CircleAlert size={14} />}
        </span>
      </button>
      <button className="icon-button history-actions-toggle" type="button" aria-label={`对话操作：${item.title}`} title="对话操作"
        aria-expanded={menu === item.id} aria-controls={'history-actions-' + item.id} onClick={() => {
          setError('');
          setMenu(menu === item.id ? '' : item.id);
        }}><Ellipsis size={17} /></button>
      {menu === item.id && <div className="history-actions" id={'history-actions-' + item.id}>
        <button type="button" disabled={busy} onClick={() => {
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
        }}><Pencil size={15} /> 重命名</button>
        {!item.archived && <button type="button" disabled={busy} onClick={() => void update(item.id, { pinned: !item.pinned })}>
          {item.pinned ? <PinOff size={15} /> : <Pin size={15} />} {item.pinned ? '取消置顶' : '置顶'}
        </button>}
        <button type="button" disabled={busy} onClick={() => void update(item.id, { archived: !item.archived })}>
          {item.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />} {item.archived ? '取消归档' : '归档'}
        </button>
      </div>}
    </div>;
  }

  return <div className="history-scroll">
    {error && !renaming && <p className="field-error" role="alert">{error}</p>}
    {pinned.length > 0 && <section className="history-group" aria-label="置顶">
      <h2 className="history-label">置顶</h2>
      <nav aria-label="置顶对话">{pinned.map(row)}</nav>
    </section>}
    <section className="history-group">
      <h2 className="history-label">会话</h2>
      <nav aria-label="云端对话">{recent.map(row)}</nav>
      {recent.length === 0 && <p className="history-empty muted">暂无最近会话</p>}
    </section>
    <button className="history-archive-toggle" type="button" aria-expanded={showArchive} aria-controls="archived-conversations"
      onClick={() => { setMenu(''); setShowArchive(!showArchive); }}>
      {showArchive ? <ChevronDown size={15} /> : <ChevronRight size={15} />}<Archive size={15} /> 已归档
    </button>
    <nav id="archived-conversations" aria-label="已归档对话" hidden={!showArchive}>
      {archived.map(row)}
      {!archived.length && <p className="muted history-label">暂无已归档对话。</p>}
    </nav>
    <dialog ref={dialog} className="profile-dialog" aria-labelledby="rename-title"
      onKeyDown={(event) => event.stopPropagation()} onCancel={(event) => { if (busy) event.preventDefault(); }}
      onClose={() => { suggestionRequest.current?.abort(); setRenaming(''); setError(''); }}>
      <h2 id="rename-title">重命名对话</h2>
      <form className="account-form rename-form" onSubmit={rename}>
        <label>对话标题<input ref={renameInput} name="title" autoComplete="off" value={title} maxLength={200} disabled={busy} aria-invalid={!!error}
          onChange={(event) => { setTitle(event.target.value); setError(''); }} /></label>
        {suggestionStatus && <small className="muted" role="status">{suggestionStatus}</small>}
        {suggestion && <div className="title-suggestion"><small className="muted">参考标题</small>
          <button type="button" disabled={busy} onClick={() => { setTitle(suggestion); setError(''); renameInput.current?.focus(); }}>
            {suggestion}
          </button>
        </div>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="account-actions">
          <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
          <button className="primary" disabled={busy}>保存</button>
        </div>
      </form>
    </dialog>
  </div>;
}
