import { useEffect, useRef, useState } from 'react';
import { Download, FileImage, Files, List, PanelRightClose, RefreshCw, Trash2, Upload } from 'lucide-react';
import type { Api, Message } from './conversations';

type ConversationFile = { id: string; name: string; contentType: string; size: number };
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function fileSize(size: number) {
  if (size < 1024) return `${size} B`;
  return size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

function ConversationFiles({ conversationId, api }: { conversationId: string; api: Api }) {
  const [files, setFiles] = useState<ConversationFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState('');
  const [previewFailed, setPreviewFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const root = '/v1/conversations/' + conversationId + '/files';

  async function load() {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError('');
    try {
      const result = await api<{ files: ConversationFile[] }>(root, { signal: controller.signal });
      if (!controller.signal.aborted) setFiles(result.files);
    } catch {
      if (!controller.signal.aborted) setError('无法加载文件列表，请重试。');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => pending.current?.abort();
  }, [api, root]);

  async function mutate(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '文件操作失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className="file-toolbar">
      <label className="file-picker">
        <Upload size={16} aria-hidden="true" /> 上传文件
        <input type="file" disabled={busy || loading} onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          const body = new FormData();
          body.append('file', file);
          void mutate(async () => {
            const item = await api<ConversationFile>(root, { method: 'POST', body });
            setFiles((current) => [...current, item]);
          });
        }} />
      </label>
      <button type="button" className="icon-button" disabled={busy || loading} aria-label="刷新文件列表" title="刷新文件列表"
        onClick={() => void load()}><RefreshCw size={16} /></button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {loading ? <p className="muted" role="status">正在加载文件…</p> :
      !files.length && !error && <p className="muted">此对话暂无文件。</p>}
    {busy && <p className="muted" role="status">正在处理文件…</p>}
    <ul className="attachment-list">
      {files.map(({ id, name, contentType, size }) => <li key={id}>
        <div className="attachment-row">
          <div className="attachment-info">
            <span title={name}>{name}</span>
            <small className="muted">{fileSize(size)}</small>
          </div>
          <div className="attachment-actions">
            {imageTypes.has(contentType) && <button type="button" className="icon-button" title="预览图片"
              aria-label={`预览 ${name}`} aria-expanded={preview === id} onClick={() => {
                setPreview(preview === id ? '' : id);
                setPreviewFailed(false);
              }}><FileImage size={16} /></button>}
            <a className="icon-button" href={root + '/' + id} download={name} title="下载文件" aria-label={`下载 ${name}`}>
              <Download size={16} />
            </a>
            <button type="button" className="icon-button" title="删除文件" aria-label={`删除 ${name}`} disabled={busy}
              onClick={() => void mutate(async () => {
                await api(root + '/' + id, { method: 'DELETE' });
                setFiles((current) => current.filter((item) => item.id !== id));
              })}><Trash2 size={16} /></button>
          </div>
        </div>
        {preview === id && (previewFailed ? <p className="error" role="alert">无法预览此图片。</p> :
          <img className="attachment-preview" src={root + '/' + id + '?inline=1'} alt={name}
            onError={() => setPreviewFailed(true)} />)}
      </li>)}
    </ul>
  </>;
}

export function ConversationSidebar({ selected, api, messages, error, close, locate, hidden }: {
  selected: string; api: Api; messages?: Message[]; error: string;
  close: () => void; locate: (id: string) => void; hidden: boolean;
}) {
  const [tab, setTab] = useState<'files' | 'questions'>('files');
  const questions = messages?.filter(({ role }) => role === 'user');
  return <aside className="conversation-sidebar" id="conversation-sidebar" aria-label="对话侧栏" hidden={hidden}
    onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
    <div className="conversation-sidebar-header">
      <div className="sidebar-tabs" role="tablist" aria-label="对话信息" onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'files' : event.key === 'End' ? 'questions' : tab === 'files' ? 'questions' : 'files';
        setTab(next);
        document.getElementById('sidebar-tab-' + next)?.focus();
      }}>
        <button id="sidebar-tab-files" role="tab" aria-controls="sidebar-files" aria-selected={tab === 'files'}
          tabIndex={tab === 'files' ? 0 : -1} onClick={() => setTab('files')}><Files size={16} /> 文件</button>
        <button id="sidebar-tab-questions" role="tab" aria-controls="sidebar-questions" aria-selected={tab === 'questions'}
          tabIndex={tab === 'questions' ? 0 : -1} onClick={() => setTab('questions')}><List size={16} /> 问题</button>
      </div>
      <button type="button" className="icon-button" aria-label="收起对话侧栏" title="收起对话侧栏" onClick={close}><PanelRightClose size={18} /></button>
    </div>
    <div id="sidebar-files" className="sidebar-content" role="tabpanel" aria-labelledby="sidebar-tab-files" hidden={tab !== 'files'}>
      {selected ? <ConversationFiles key={selected} conversationId={selected} api={api} /> :
        <p className="muted">请选择一个对话。</p>}
    </div>
    <div id="sidebar-questions" className="sidebar-content" role="tabpanel" aria-labelledby="sidebar-tab-questions" hidden={tab !== 'questions'}>
      {!selected ? <p className="muted">请选择一个对话。</p> : !questions ? (
        error ? <p className="error" role="alert">无法加载问题列表。</p> : <p className="muted" role="status">正在加载问题…</p>
      ) : questions.length ? <ol className="question-list">
        {questions.map(({ id, content }) => <li key={id}>
          <button type="button" title={content} onClick={() => locate(id)}>{content}</button>
        </li>)}
      </ol> : <p className="muted">此对话暂无问题。</p>}
    </div>
  </aside>;
}
