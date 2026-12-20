import { useEffect, useLayoutEffect, useId, useRef, useState } from 'react';
import { Ban, Copy, Eye, Link2, Share2, X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../dialog';
import { ApiError, type Api, type Message, type Summary } from './conversations';
import { SharedConversation, type SharedContent } from './SharedConversation';
import { fileSizeLabel } from './FileTypeIcon';
import './conversation-share.css';

type ShareCapabilities = { enabled: boolean; maxMessages: number; maxFiles: number };
type ConversationFile = { id: string; name: string; size: number; messageId?: string; generated?: boolean };
type SharePreview = { content: SharedContent; previewProof: string };
type ShareSelection = { title: string; days: number; messageIds: string[]; fileIds: string[] };
type ShareRecord = {
  id: string; title: string; expiresAt: string; messageCount: number; fileCount: number;
  status: 'active' | 'expired' | 'revoked' | 'disabled'; url?: string;
};
type ShareList = { items: ShareRecord[]; nextCursor: string | null };
type Range = 'recent' | 'all' | 'custom';
type View = 'id' | 'options' | 'preview' | 'created' | 'manage';
const statuses = { active: '有效', expired: '已过期', revoked: '已撤销', disabled: '已停用' };
const expiry = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function selectable(message: Message) {
  return message.role === 'user' || (message.status === 'completed' && !!message.content.trim());
}

function messageGroups(messages: Message[]) {
  const groups = new Map<string, Message[]>();
  for (const message of messages) {
    const group = groups.get(message.turnId) ?? [];
    group.push(message);
    groups.set(message.turnId, group);
  }
  return [...groups.entries()];
}

function errorText(error: unknown) {
  return error instanceof ApiError ? error.message : '请求失败，请重试。';
}

export function ConversationShareControls({ api, conversation, messages, partial }: {
  api: Api; conversation: Summary; messages: Message[]; partial: boolean;
}) {
  const [view, setView] = useState<'id' | 'options'>();
  const trigger = useRef<HTMLButtonElement>(null);
  const idTrigger = useRef<HTMLButtonElement>(null);
  const [capabilities, setCapabilities] = useState<ShareCapabilities>();
  const [capabilityError, setCapabilityError] = useState(false);
  const idPreview = conversation.id.length > 8 ? `${conversation.id.slice(0, 8)}…` : conversation.id;
  useEffect(() => {
    const abort = new AbortController();
    const load = () => void api<ShareCapabilities>('/v1/conversation-share-capabilities', { signal: abort.signal })
      .then((result) => {
        if (!abort.signal.aborted) {
          setCapabilities(result);
          setCapabilityError(false);
        }
      }).catch(() => { if (!abort.signal.aborted) setCapabilityError(true); });
    load();
    window.addEventListener('focus', load);
    return () => { abort.abort(); window.removeEventListener('focus', load); };
  }, [api, view]);
  return <>
    <button type="button" ref={idTrigger} className="icon-button conversation-id-trigger"
      title={`sessionID：${conversation.id}`} aria-label={`sessionID：${idPreview}`} aria-haspopup="dialog" onClick={() => setView('id')}>
      <Copy size={16} aria-hidden="true" /><span>sessionID：{idPreview}</span>
    </button>
    <button type="button" ref={trigger} className="icon-button" title="分享会话" aria-label="分享会话" onClick={() => setView('options')}>
      <Share2 size={16} aria-hidden="true" />
    </button>
    {view && <ConversationShareDialog api={api} conversation={conversation} visibleMessages={messages} partial={partial} initial={view}
      capabilities={capabilities} capabilityError={capabilityError} close={() => {
        setView(undefined);
        (view === 'id' ? idTrigger : trigger).current?.focus();
      }} />}
  </>;
}

function ConversationShareDialog({ api, conversation, visibleMessages, partial, initial, capabilities, capabilityError, close }: {
  api: Api; conversation: Summary; visibleMessages: Message[]; partial: boolean; initial: 'id' | 'options';
  capabilities?: ShareCapabilities; capabilityError: boolean; close: () => void;
}) {
  const headingId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [view, setView] = useState<View>(initial);
  const [title, setTitle] = useState(conversation.title);
  const [days, setDays] = useState(7);
  const [range, setRange] = useState<Range>('recent');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(new Set<string>());
  const customInitialized = useRef(false);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [includeFiles, setIncludeFiles] = useState(false);
  const [files, setFiles] = useState<ConversationFile[]>();
  const [filesLoading, setFilesLoading] = useState(false);
  const [fileError, setFileError] = useState('');
  const [selectedFiles, setSelectedFiles] = useState(new Set<string>());
  const [preview, setPreview] = useState<SharePreview & { selection: ShareSelection; key: string }>();
  const [created, setCreated] = useState<ShareRecord>();
  const [shares, setShares] = useState<ShareList>({ items: [], nextCursor: null });
  const [revoke, setRevoke] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [fallbackLink, setFallbackLink] = useState('');
  const [fullMessages, setFullMessages] = useState<Message[]>();
  const [messageError, setMessageError] = useState(false);
  const [messageRetry, setMessageRetry] = useState(0);
  const apiRoot = '/v1/conversations/' + conversation.id;
  const shareRoot = apiRoot + '/shares';
  const messages = partial ? fullMessages ?? [] : visibleMessages;
  const eligible = messages.filter(selectable);
  const groups = messageGroups(eligible);
  const recent = new Set(groups.slice(-3).flatMap(([, group]) => group.map(({ id }) => id)));
  const picked = eligible.filter(({ id }) => range === 'all' || (range === 'recent' ? recent : selected).has(id));
  const pickedFiles = includeFiles ? (files ?? []).filter(({ id }) => selectedFiles.has(id)) : [];
  const searchTerm = search.trim().toLocaleLowerCase();
  const filteredGroups = groups.map(([turn, group]) => ({ turn, group, matching: group.filter(({ content }) => content.toLocaleLowerCase().includes(searchTerm)) }))
    .filter(({ matching }) => matching.length > 0);
  const oversized = picked.length > (capabilities?.maxMessages ?? 500) || pickedFiles.length > (capabilities?.maxFiles ?? 20);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element) return bindDialogLightDismiss(element, closeDialog, () => !busy);
  }, [busy, close]);
  useEffect(() => { heading.current?.focus(); }, [view]);
  useEffect(() => {
    if (view !== 'options' || !capabilities?.enabled || !partial) return;
    const controller = new AbortController();
    setMessageError(false);
    void api<{ messages: Message[] }>(apiRoot, { signal: controller.signal }).then(({ messages }) => {
      if (!controller.signal.aborted) setFullMessages(messages);
    }).catch(() => {
      if (!controller.signal.aborted) setMessageError(true);
    });
    return () => controller.abort();
  }, [api, apiRoot, capabilities?.enabled, partial, view, messageRetry]);

  function changeView(next: View) {
    setView(next);
    setError('');
    setNotice('');
    setFallbackLink('');
    setRevoke(undefined);
  }

  function chooseRange(next: Range) {
    if (next === 'custom' && !customInitialized.current) {
      customInitialized.current = true;
      setSelected(new Set(picked.map(({ id }) => id)));
    }
    setRange(next);
  }

  function toggle(ids: string[], checked: boolean, set: (update: (previous: Set<string>) => Set<string>) => void) {
    set((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function loadFiles() {
    if (filesLoading) return;
    setFilesLoading(true);
    setFileError('');
    try {
      const result = await api<{ files: ConversationFile[] }>(apiRoot + '/files');
      setFiles(result.files);
    } catch (failure) {
      setFileError(errorText(failure));
    } finally {
      setFilesLoading(false);
    }
  }

  async function copy(value: string, label: string) {
    setNotice('');
    try {
      await navigator.clipboard.writeText(value);
      setFallbackLink('');
      setNotice(label);
    } catch {
      setFallbackLink(value);
    }
  }

  async function prepare() {
    if (busy || messageError || oversized || !title.trim() || picked.length === 0) return;
    const selection = { title, days, messageIds: picked.map(({ id }) => id), fileIds: pickedFiles.map(({ id }) => id) };
    setBusy(true);
    setError('');
    try {
      const result = await api<SharePreview>(shareRoot + '/preview', { method: 'POST', body: JSON.stringify(selection) });
      setPreview({ ...result, selection, key: crypto.randomUUID() });
      changeView('preview');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function publish() {
    if (!preview || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<ShareRecord>(shareRoot, {
        method: 'POST', body: JSON.stringify({ ...preview.selection, previewProof: preview.previewProof, idempotencyKey: preview.key }),
      });
      setCreated(result);
      changeView('created');
      if (result.url) void copy(result.url, '分享链接已复制。');
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'SHARE_PREVIEW_CHANGED') {
        changeView('options');
        if (includeFiles) void loadFiles();
      }
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function loadShares(cursor?: string, revokeId?: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (revokeId) await api(shareRoot + '/' + revokeId, { method: 'DELETE' });
      const url = cursor ? shareRoot + '?cursor=' + encodeURIComponent(cursor) : shareRoot;
      const result = await api<ShareList>(url);
      setShares((previous) => cursor ? { ...result, items: [...previous.items, ...result.items] } : result);
      if (revokeId) {
        setRevoke(undefined);
        setNotice('已撤销分享。');
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  function manage() {
    changeView('manage');
    void loadShares();
  }

  function closeDialog() {
    dialog.current?.close();
    close();
  }

  const dialogTitle = { id: '会话 ID', options: '分享会话', preview: '预览分享', created: '分享链接', manage: '管理分享' }[view];
  return <dialog ref={dialog} className="profile-dialog conversation-share-dialog" aria-labelledby={headingId}
    onCancel={(event) => { event.preventDefault(); if (!busy) closeDialog(); }}>
    <header className="share-dialog-heading">
      <h2 id={headingId} ref={heading} tabIndex={-1}>{dialogTitle}</h2>
      <button className="icon-button" type="button" aria-label="关闭" disabled={busy} onClick={closeDialog}><X size={18} /></button>
    </header>
    <div className="share-dialog-body" key={view}>
      {view === 'id' && <label>完整会话 ID
        <input className="share-value" readOnly value={conversation.id} onFocus={(event) => event.currentTarget.select()} />
      </label>}
      {view === 'options' && <>
        {capabilities?.enabled ? <form id={headingId + '-form'} className="share-options" onSubmit={(event) => { event.preventDefault(); void prepare(); }}>
          <p>任何持有链接的人都可以查看。请检查标题和正文是否含有敏感内容。</p>
          <div className="share-options-fields">
            <label>分享标题<input required maxLength={200} value={title} disabled={busy} onChange={(event) => setTitle(event.target.value)} /></label>
            <label>有效期<select value={days} disabled={busy} onChange={(event) => setDays(Number(event.target.value))}>
              <option value={1}>1 天</option><option value={7}>7 天</option><option value={30}>30 天</option>
            </select></label>
          </div>
          <fieldset disabled={busy || (partial && !fullMessages) || messageError}>
            <legend>聊天记录</legend>
            <div className="share-range">
              {([['recent', '最近 3 轮'], ['all', '当前全部'], ['custom', '自定义']] as const).map(([value, label]) =>
                <label key={value}><input type="radio" name={headingId + '-range'} checked={range === value} onChange={() => chooseRange(value)} />{label}</label>)}
            </div>
            {range === 'custom' && <div className="share-custom">
              <input type="search" aria-label="搜索消息" placeholder="搜索消息" value={search} onChange={(event) => setSearch(event.target.value)} />
              {filteredGroups.length === 0 && <p className="muted">没有符合条件的消息。</p>}
              <ul>{filteredGroups.map(({ turn, group, matching }) => {
                const ids = group.map(({ id }) => id);
                const checked = ids.every((id) => selected.has(id));
                const partial = !checked && ids.some((id) => selected.has(id));
                const open = expanded.has(turn) || !!searchTerm;
                const label = matching[0].content.trim().replace(/\s+/g, ' ').slice(0, 100) || '附件消息';
                return <li key={turn}>
                  <div className="share-turn">
                    <label><input type="checkbox" checked={checked} ref={(input) => { if (input) input.indeterminate = partial; }}
                      onChange={(event) => toggle(ids, event.target.checked, setSelected)} /><span>{label}</span></label>
                    {group.length > 1 && !searchTerm && <button type="button" aria-expanded={open}
                      onClick={() => toggle([turn], !open, setExpanded)}>{open ? '收起' : '展开'}</button>}
                  </div>
                  {open && <ul className="share-turn-messages">{matching.map(({ id, role, content }) =>
                    <li key={id}><label><input type="checkbox" checked={selected.has(id)}
                      onChange={(event) => toggle([id], event.target.checked, setSelected)} />
                    <span><strong>{role === 'assistant' ? '助手' : '用户'}</strong> {content.trim().slice(0, 140) || '附件消息'}</span></label></li>)}</ul>}
                </li>;
              })}</ul>
            </div>}
            {(!partial || fullMessages) && !eligible.length && <p className="muted">会话暂无可分享的消息。</p>}
          </fieldset>
          {partial && !fullMessages && !messageError && <p role="status">正在加载聊天记录…</p>}
          {messageError && <p role="alert">无法加载聊天记录。 <button type="button" onClick={() => setMessageRetry((retry) => retry + 1)}>重试</button></p>}
          <fieldset disabled={busy}>
            <legend>会话文件</legend>
            <label className="share-inline"><input type="checkbox" checked={includeFiles} onChange={(event) => {
              setIncludeFiles(event.target.checked);
              if (event.target.checked && !files) void loadFiles();
            }} />分享所选文件</label>
            {includeFiles && <>
              <p className="muted">访客可以下载勾选的文件。正文引用的文字仍随消息分享。</p>
              {filesLoading && <p role="status">正在加载文件…</p>}
              {fileError && <p role="alert">{fileError} <button type="button" onClick={() => void loadFiles()}>重试</button></p>}
              {!fileError && !filesLoading && files?.length === 0 && <p className="muted">此会话暂无文件。</p>}
              <ul className="share-file-options">{files?.map((file) => {
                const source = messages.find(({ id }) => id === file.messageId);
                return <li key={file.id}><label><input type="checkbox" checked={selectedFiles.has(file.id)}
                  onChange={(event) => toggle([file.id], event.target.checked, setSelectedFiles)} />
                <span>{file.name}<small>{file.generated ? '生成' : '上传'} · {fileSizeLabel(file.size)}
                  {source?.content && ' · ' + source.content.trim().slice(0, 60)}</small></span></label></li>;
              })}</ul>
            </>}
          </fieldset>
          {oversized && <p role="alert">所选消息或文件超过单条链接的上限。</p>}
        </form> : <p>{capabilityError ? '无法加载分享设置，请关闭后重试。' : capabilities ? '会话分享当前未启用。' : '正在检查分享设置…'}</p>}
      </>}
      {view === 'preview' && preview && <SharedConversation content={preview.content} preview />}
      {view === 'created' && created && <>
        {created.url ? <label>只读分享链接
          <input className="share-value" readOnly value={created.url} onFocus={(event) => event.currentTarget.select()} />
        </label> : <p>此分享已不可用。</p>}
        <p className="muted">有效期至 {expiry.format(new Date(created.expiresAt))}</p>
      </>}
      {view === 'manage' && <>
        {!busy && shares.items.length === 0 && <p className="muted">暂无分享链接。</p>}
        {busy && <p role="status">正在处理…</p>}
        <ul className="share-records">{shares.items.map((item) => <li key={item.id}>
          <strong>{item.title}</strong>
          <small>{statuses[item.status]} · {item.messageCount} 条消息 · {item.fileCount} 个文件 · {expiry.format(new Date(item.expiresAt))} 到期</small>
          {item.url && <div className="share-record-actions">
            <button type="button" disabled={busy} onClick={() => void copy(item.url!, '分享链接已复制。')}><Copy size={14} aria-hidden="true" /> 复制链接</button>
            <button type="button" className="danger-button" disabled={busy} onClick={() => setRevoke(item.id)}><Ban size={14} aria-hidden="true" /> 撤销</button>
          </div>}
          {revoke === item.id && <div className="share-revoke">
            <p>撤销后，访客无法再次打开链接或下载文件。访客已下载的副本仍由访客持有。</p>
            <button type="button" disabled={busy} onClick={() => setRevoke(undefined)}>取消</button>
            <button type="button" disabled={busy} onClick={() => void loadShares(undefined, item.id)}>确认撤销</button>
          </div>}
        </li>)}</ul>
        {shares.nextCursor && <button type="button" disabled={busy} onClick={() => void loadShares(shares.nextCursor!)}>加载更多</button>}
      </>}
      {fallbackLink && <label>请手动复制<input className="share-value" readOnly value={fallbackLink}
        onFocus={(event) => event.currentTarget.select()} /></label>}
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
    <footer className="share-dialog-footer">
      {view === 'id' && <button className="primary" type="button" onClick={() => void copy(conversation.id, '会话 ID 已复制。')}><Copy size={15} aria-hidden="true" /> 复制会话 ID</button>}
      {view === 'options' && <>
        <button type="button" disabled={busy} onClick={manage}><Link2 size={14} aria-hidden="true" /> 管理分享</button>
        <span className="share-count" aria-live="polite">{capabilities?.enabled && <>已选 {picked.length} 条消息 · {pickedFiles.length} 个文件</>}</span>
        <button type="button" disabled={busy} onClick={closeDialog}>取消</button>
        {capabilities?.enabled && <button className="primary" type="submit" form={headingId + '-form'}
          disabled={busy || messageError || oversized || !title.trim() || !picked.length || (includeFiles && (filesLoading || !!fileError))}><Eye size={14} aria-hidden="true" /> {busy ? '正在预览…' : '预览'}</button>}
      </>}
      {view === 'preview' && <>
        <button type="button" disabled={busy} onClick={() => changeView('options')}>返回编辑</button>
        <button className="primary" type="button" disabled={busy} onClick={() => void publish()}><Link2 size={14} aria-hidden="true" /> {busy ? '正在生成…' : '生成链接'}</button>
      </>}
      {view === 'created' && <>
        <button type="button" onClick={manage}><Link2 size={14} aria-hidden="true" /> 管理分享</button>
        {created?.url && <button className="primary" type="button" onClick={() => void copy(created.url!, '分享链接已复制。')}><Copy size={14} aria-hidden="true" /> 复制链接</button>}
      </>}
      {view === 'manage' && <button type="button" disabled={busy} onClick={() => changeView('options')}>返回</button>}
    </footer>
  </dialog>;
}
