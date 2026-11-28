import { ChevronRight, Eye, Pencil, Plus, RefreshCw, Save, Send, X, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, dateLabel, errorMessage as commonErrorMessage } from '../../api';
import type { AdminPageProps } from '../../api';
import { Pager, usePage } from '../paging';
import './announcements.css';

const collection = '/v1/admin/announcements';
const labels = { draft: '草稿', published: '已发布', scheduled: '待生效', live: '生效中', expired: '已到期', withdrawn: '已撤回' };
type Status = keyof typeof labels;
type Announcement = {
  id: string;
  revision: number;
  title: string;
  body: string;
  status: 'draft' | 'published' | 'withdrawn';
  displayStatus: Exclude<Status, 'published'>;
  startsAt: string | null;
  endsAt: string | null;
  updatedAt: string;
};
const deviceZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;

function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if (error.code === 'REVISION_CONFLICT') return '公告已被更新。列表已刷新，请重新选择公告。';
    if (error.code === 'INVALID_STATUS_TRANSITION') return '公告状态已变化。列表已刷新，请重新选择公告。';
  }
  return commonErrorMessage(error);
}

export default function AnnouncementsPage({ api }: AdminPageProps) {
  const [filter, setFilter] = useState<Status | ''>('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [selection, setSelection] = useState<Announcement | 'new' | null>(null);
  const [working, setWorking] = useState(false);
  const editor = useRef<HTMLElement>(null);
  const paging = usePage<Announcement>(api, collection, filter ? `status=${filter}` : '');
  const { page: list, error: listError } = paging;
  const loading = !list && !listError;
  const selectedItem = !selection || selection === 'new' ? null :
    list?.items.find((item) => item.id === selection.id && item.revision === selection.revision) ?? selection;

  useEffect(() => {
    if (selection) editor.current?.scrollIntoView({ block: 'nearest' });
  }, [selection]);

  function select(value: Announcement | 'new' | null) {
    setActionError('');
    setNotice('');
    setSelection(value);
  }

  async function mutate(path: string, method: string, input: object, message: string) {
    setWorking(true);
    setActionError('');
    setNotice('');
    try {
      const updated = await api<Announcement>(`${collection}${path}`, { method, body: JSON.stringify(input) });
      setSelection(updated);
      paging.reset();
      setNotice(message);
    } catch (error) {
      setActionError(errorMessage(error));
      if (error instanceof ApiError && ['REVISION_CONFLICT', 'INVALID_STATUS_TRANSITION'].includes(error.code)) {
        setSelection(null);
        setFilter('');
        paging.reset();
      }
    } finally {
      setWorking(false);
    }
  }

  return (
    <section className="announcement-page">
      <div className="page-header"><h1>站内公告</h1></div>
      <div className="announcement-toolbar">
        <div className="announcement-actions">
          <label htmlFor="announcement-status">状态</label>
          <select id="announcement-status" value={filter} onChange={(event) => { setFilter(event.target.value as Status | ''); paging.reset(); }}>
            <option value="">全部</option>
            {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div className="announcement-actions">
          <button type="button" className="icon-button" title="刷新列表" aria-label="刷新列表" disabled={loading}
            onClick={paging.refresh}><RefreshCw size={16} /></button>
          <button type="button" className="primary" disabled={working} onClick={() => select('new')}>
            <Plus size={16} />新建草稿
          </button>
        </div>
      </div>
      {actionError && <p role="alert" className="error announcement-message">{actionError}</p>}
      {notice && <p role="status" className="success announcement-message">{notice}</p>}
      <div className={`announcement-layout${selection ? ' with-editor' : ''}`}>
        <div className="announcement-list" aria-busy={loading}>
          {listError && <p role="alert" className="error announcement-message">{listError}</p>}
          {loading && <p role="status" className="announcement-empty">正在加载公告…</p>}
          {!loading && list?.items.length === 0 && <p className="announcement-empty">暂无符合条件的公告</p>}
          {!loading && list && list.items.length > 0 && <ul aria-label="公告列表">
            {list.items.map((item) => <li key={item.id}>
              <button type="button" className="announcement-row" disabled={working}
                aria-current={selection && selection !== 'new' && selection.id === item.id ? 'true' : undefined}
                onClick={() => select(item)}>
                <span className="announcement-row-content">
                  <strong>{item.title}</strong>
                  <time dateTime={item.startsAt ?? item.updatedAt}>{dateLabel(item.startsAt ?? item.updatedAt)}</time>
                </span>
                <StatusLabel status={item.displayStatus} />
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </li>)}
          </ul>}
          {(paging.previous || paging.next) && <nav aria-label="公告分页"><Pager {...paging} /></nav>}
        </div>
        {selection && <section ref={editor} className="announcement-editor" aria-label="公告详情">
          <AnnouncementEditor key={selection === 'new' ? 'new' : `${selection.id}:${selection.revision}`}
            item={selectedItem} working={working} mutate={mutate} onClose={() => select(null)} />
        </section>}
      </div>
    </section>
  );
}

function StatusLabel({ status }: { status: Announcement['displayStatus'] }) {
  return <span className={`status announcement-state state-${status}`}>{labels[status]}</span>;
}

function Preview({ title, body }: { title: string; body: string }) {
  return <article className="announcement-preview"><h3>{title || '无标题'}</h3><div>{body || '暂无正文'}</div></article>;
}

type EditorProps = {
  item: Announcement | null;
  working: boolean;
  onClose(): void;
  mutate(path: string, method: string, input: object, message: string): Promise<void>;
};

function AnnouncementEditor({ item, working, mutate, onClose }: EditorProps) {
  const [title, setTitle] = useState(item?.title ?? '');
  const [body, setBody] = useState(item?.body ?? '');
  const [preview, setPreview] = useState(false);
  const [mode, setMode] = useState<'now' | 'schedule'>('now');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [reason, setReason] = useState('');
  const [dateError, setDateError] = useState('');
  const editable = !item || item.status === 'draft';
  const dirty = title !== item?.title || body !== item?.body;

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim() || !body.trim()) return;
    if (item) void mutate(`/${item.id}`, 'PATCH', { revision: item.revision, title, body }, '草稿已保存');
    else void mutate('', 'POST', { title, body }, '草稿已创建');
  }

  function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!item || dirty) return;
    const startsAt = mode === 'schedule' ? new Date(start) : undefined;
    const endsAt = end ? new Date(end) : undefined;
    if ((startsAt && Number.isNaN(startsAt.getTime())) || (endsAt && Number.isNaN(endsAt.getTime()))) {
      setDateError('请输入有效的日期和时间。');
      return;
    }
    if (endsAt && endsAt <= (startsAt ?? new Date())) {
      setDateError('到期时间须晚于生效时间。');
      return;
    }
    setDateError('');
    void mutate(`/${item.id}/publish`, 'POST', {
      revision: item.revision, startsAt: startsAt?.toISOString(), endsAt: endsAt?.toISOString(),
    }, mode === 'schedule' ? '公告已安排发布' : '公告已发布');
  }

  return <>
    <div className="announcement-editor-heading"><h2>{!item ? '新建草稿' : editable ? '编辑草稿' : '公告详情'}</h2>
      <div className="announcement-actions">
        {item && <StatusLabel status={item.displayStatus} />}
        <button type="button" className="icon-button" aria-label="关闭详情" title="关闭详情" disabled={working} onClick={onClose}><X size={17} /></button>
      </div>
    </div>
    {editable ? <>
      <div className="announcement-actions" aria-label="草稿视图">
        <button type="button" aria-pressed={!preview} onClick={() => setPreview(false)}><Pencil size={15} />编辑</button>
        <button type="button" aria-pressed={preview} onClick={() => setPreview(true)}><Eye size={16} />预览</button>
      </div>
      {preview ? <Preview title={title} body={body} /> : <form onSubmit={save} className="announcement-form">
        <label>标题<input required value={title} maxLength={200} disabled={working} onChange={(event) => setTitle(event.target.value)} /></label>
        <label>正文<textarea required value={body} maxLength={20000} rows={7} disabled={working} onChange={(event) => setBody(event.target.value)} /></label>
        <button type="submit" disabled={working || !title.trim() || !body.trim() || (!!item && !dirty)}><Save size={16} />保存草稿</button>
      </form>}
      {item && <form onSubmit={publish} className="announcement-form announcement-operation">
        <h3>发布设置</h3>
        <label>生效方式<select disabled={working} value={mode} onChange={(event) => { setMode(event.target.value as typeof mode); setDateError(''); }}>
          <option value="now">立即发布</option><option value="schedule">定时发布</option>
        </select></label>
        {mode === 'schedule' && <label>生效时间<input type="datetime-local" required value={start} disabled={working}
          onChange={(event) => { setStart(event.target.value); setDateError(''); }} /></label>}
        <label>到期时间（可选）<input type="datetime-local" value={end} disabled={working}
          onChange={(event) => { setEnd(event.target.value); setDateError(''); }} /></label>
        <small>设备时区 {deviceZone}</small>
        {dirty && <small>请先保存正文修改。</small>}
        {dateError && <p role="alert" className="error">{dateError}</p>}
        <button type="submit" className="primary" disabled={working || dirty}><Send size={16} />{mode === 'schedule' ? '安排发布' : '立即发布'}</button>
      </form>}
    </> : <>
      <Preview title={item.title} body={item.body} />
      <dl className="announcement-window">
        <dt>生效时间</dt><dd>{item.startsAt ? <time dateTime={item.startsAt}>{dateLabel(item.startsAt)}</time> : '—'}</dd>
        <dt>到期时间</dt><dd>{item.endsAt ? <time dateTime={item.endsAt}>{dateLabel(item.endsAt)}</time> : '无'}</dd>
      </dl>
      {item.status === 'published' && <form className="announcement-form announcement-operation" onSubmit={(event) => {
        event.preventDefault();
        if (reason.trim()) void mutate(`/${item.id}/withdraw`, 'POST', { revision: item.revision, reason }, '公告已撤回');
      }}>
        <label>撤回原因<input required value={reason} maxLength={500} disabled={working} onChange={(event) => setReason(event.target.value)} /></label>
        <button type="submit" className="announcement-danger" disabled={working || !reason.trim()}><XCircle size={16} />撤回公告</button>
      </form>}
    </>}
  </>;
}
