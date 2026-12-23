import { useEffect, useRef, useState } from 'react';
import { Download, FileImage, FileText, Files, FolderOpen, List, LocateFixed, Mail, MessageSquare, PanelRightClose, RefreshCw, RotateCw, Trash2 } from 'lucide-react';
import { FileTypeIcon, filePresentation } from './FileTypeIcon';
import { keepDrawerFocus } from './drawerFocus';
import { readerFormat, type OpenFileReader } from './fileReaderTypes';
import type { Api, EmailAttachmentSourceMeta, Message } from './conversations';
import { DocumentPreview, type AttachmentDocument, type DocumentLocation } from './DocumentPreview';

type ConversationFile = { id: string; name: string; contentType: string; size: number; document?: AttachmentDocument; generated?: boolean; sourceKind?: 'uploaded' | 'generated' | 'email_attachment'; sourceMeta?: EmailAttachmentSourceMeta; messageId?: string };
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const documentStatus = { unparsed: '未解析', queued: '等待解析', parsing: '解析中', ready: '可预览', failed: '解析失败' };

function fileSize(size: number) {
  if (size < 1024) return `${size} B`;
  return size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

function ConversationFiles({ conversationId, api, active, target, messageRevision, locate, openFileReader, activeFileId }: {
  conversationId: string; api: Api; active: boolean; target?: DocumentLocation; messageRevision?: string; locate: (id: string) => void;
  openFileReader: OpenFileReader; activeFileId?: string;
}) {
  const [files, setFiles] = useState<ConversationFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(target?.attachment ?? '');
  const [source, setSource] = useState(target?.source);
  const [previewFailed, setPreviewFailed] = useState(false);
  const pending = useRef<{ controller: AbortController; manual: boolean } | null>(null);
  const previousCount = useRef(messageRevision);
  const root = '/v1/conversations/' + conversationId + '/files';

  async function load(manual = true) {
    if (!manual && pending.current?.manual) return;
    pending.current?.controller.abort();
    const controller = new AbortController();
    pending.current = { controller, manual };
    if (manual) {
      setLoading(true);
      setError('');
    }
    try {
      const result = await api<{ files: ConversationFile[] }>(root, { signal: controller.signal });
      if (!controller.signal.aborted) setFiles(result.files);
    } catch {
      if (manual && !controller.signal.aborted) setError('无法加载文件列表，请重试。');
    } finally {
      if (pending.current?.controller === controller) pending.current = null;
      if (manual && !controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => pending.current?.controller.abort();
  }, [api, root, active]);

  useEffect(() => {
    if (previousCount.current !== undefined && messageRevision !== undefined && previousCount.current !== messageRevision) {
      void load(false);
    }
    previousCount.current = messageRevision;
  }, [messageRevision]);

  const waiting = files.some(({ document }) => document?.status === 'queued' || document?.status === 'parsing');
  useEffect(() => {
    if (!active || busy || loading || !waiting) return;
    let cancelled = false;
    let timer = window.setTimeout(poll, 1500);
    async function poll() {
      await load(false);
      if (!cancelled) timer = window.setTimeout(poll, 1500);
    }
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [active, api, root, busy, loading, waiting]);

  async function mutate(action: () => Promise<void>) {
    pending.current?.controller.abort();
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

  function togglePreview(id: string) {
    setPreview(preview === id ? '' : id);
    setPreviewFailed(false);
    setSource(undefined);
  }

  function list(items: ConversationFile[]) {
    return <ul className="attachment-list">
      {items.map(({ id, name, contentType, size, document, generated, messageId }) => <li key={id}>
        <div className="attachment-row">
          <FileTypeIcon type={filePresentation(name, document?.kind)} />
          <div className="attachment-info">
            {readerFormat({ id, name }) ? <button type="button" className="reader-file-button" title={name}
              aria-expanded={activeFileId === id}
              onClick={(event) => openFileReader({ id, name, size }, event.currentTarget)}>{name}</button>
              : <span title={name}>{name}</span>}
            <small className="muted"><span>{fileSize(size)}</span>{document && <> · <span aria-live="polite">{documentStatus[document.status]}</span></>}</small>
          </div>
          <div className="attachment-actions">
            {messageId && <button type="button" className="icon-button" aria-label={`定位 ${name} 的来源消息`}
              title="定位来源消息" onClick={() => locate(messageId)}><LocateFixed size={16} /></button>}
            {(document?.status === 'ready' || (!document && imageTypes.has(contentType))) &&
              <button type="button" className="icon-button" title={document ? '预览文档' : '预览图片'}
                aria-label={`预览 ${name}`} aria-expanded={preview === id} onClick={() => togglePreview(id)}>
                {document ? <FileText size={16} /> : <FileImage size={16} />}
              </button>}
            <a className="icon-button" href={root + '/' + id} download={name} title="下载文件" aria-label={`下载 ${name}`}>
              <Download size={16} />
            </a>
            <button type="button" className="icon-button" title="删除文件" aria-label={`删除 ${name}`} disabled={busy || loading}
              onClick={() => void mutate(async () => {
                await api(root + '/' + id, { method: 'DELETE' });
                setFiles((current) => current.filter((item) => item.id !== id));
                if (preview === id) {
                  setPreview('');
                  setSource(undefined);
                }
              })}><Trash2 size={16} /></button>
          </div>
        </div>
        {(document?.status === 'failed' || document?.status === 'unparsed') && <div className="document-file-action">
          {document.status === 'failed' && <small className="error">{document.errorMessage}</small>}
          <button type="button" disabled={busy || loading} onClick={() => void mutate(async () => {
            const updated = await api<AttachmentDocument>(root + '/' + id + '/document', { method: 'POST' });
            setFiles((current) => current.map((item) => item.id === id ? { ...item, document: updated } : item));
          })}>{document.status === 'failed' ? <><RotateCw size={14} aria-hidden="true" /> 重试解析</> : <><FileText size={14} aria-hidden="true" /> 解析文档</>}</button>
        </div>}
        {preview === id && document?.status === 'ready' &&
          <DocumentPreview api={api} path={root + '/' + id + '/document/segments'} document={document}
            name={name} targetedSource={source} targetedCell={source ? target?.cell : undefined} conversation={conversationId} attachment={id} />}
        {preview === id && !source && imageTypes.has(contentType) &&
          (previewFailed ? <p className="error" role="alert">无法预览此图片。</p> :
          <img className="attachment-preview" src={root + '/' + id + '?inline=1'} alt={name} width={240} height={160} loading="lazy"
            onError={() => setPreviewFailed(true)} />)}
      </li>)}
    </ul>;
  }

  const uploads = files.filter((file) => !file.generated && file.sourceKind !== 'email_attachment');
  const emailAttachments = files.filter((file) => file.sourceKind === 'email_attachment');
  const generated = files.filter((file) => file.generated || file.sourceKind === 'generated');
  return <>
    <div className="file-toolbar">
      <h2>上传的文件</h2>
      <button type="button" className="icon-button" disabled={busy || loading} aria-label="刷新文件列表" title="刷新文件列表"
        onClick={() => void load()}><RefreshCw size={16} /></button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {loading && <p className="muted" role="status">正在加载文件…</p>}
    {source && !loading && !error && !files.some(({ id }) => id === preview) &&
      <p className="error" role="alert">来源附件已删除或无法访问。</p>}
    {busy && <p className="muted" role="status">正在处理文件…</p>}
    {!loading && !error && uploads.length === 0 && <p className="sidebar-empty muted"><FolderOpen size={15} aria-hidden="true" /> 此对话暂无上传文件。</p>}
    {list(uploads)}
    {emailAttachments.length > 0 && <>
      <h2 className="generated-files-heading"><Mail size={14} aria-hidden="true" /> 邮件附件</h2>
      {list(emailAttachments)}
    </>}
    <h2 className="generated-files-heading">生成的文件</h2>
    {!loading && !error && generated.length === 0 && <p className="sidebar-empty muted"><FileText size={15} aria-hidden="true" /> 此对话暂无生成文件。</p>}
    {list(generated)}
  </>;
}

export function ConversationSidebar({ selected, api, messages, error, close, locate, hidden, drawer, documentTarget, openFileReader, activeFileId }: {
  selected: string; api: Api; messages?: Message[]; error: string;
  close: () => void; locate: (id: string) => void; hidden: boolean; drawer: boolean;
  documentTarget?: DocumentLocation; openFileReader: OpenFileReader; activeFileId?: string;
}) {
  const [tab, setTab] = useState<'files' | 'questions'>('files');
  const questions = messages?.filter(({ role }) => role === 'user');
  return <aside className="conversation-sidebar" id="conversation-sidebar" aria-label="对话侧栏" hidden={hidden}
    role={drawer ? 'dialog' : undefined} aria-modal={drawer && !hidden || undefined}
    onKeyDown={(event) => {
      if (event.key === 'Escape') close();
      if (drawer) keepDrawerFocus(event);
    }}>
    <header className="conversation-sidebar-heading">
      <h2>对话详情</h2>
      <button type="button" className="icon-button" aria-label="收起对话侧栏" title="收起对话侧栏" onClick={close}><PanelRightClose size={18} /></button>
    </header>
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
    </div>
    <div id="sidebar-files" className="sidebar-content" role="tabpanel" aria-labelledby="sidebar-tab-files" hidden={tab !== 'files'}>
      {selected ? <ConversationFiles key={selected} conversationId={selected} api={api} active={!hidden && tab === 'files'} openFileReader={openFileReader} activeFileId={activeFileId}
        messageRevision={messages?.flatMap(({ attachments, artifacts, steps }) => [
          ...(attachments?.map(({ id }) => id) ?? []),
          ...(artifacts?.map(({ id }) => id) ?? []),
          ...(steps?.filter(({ kind, status, errorCode }) => kind === 'ocr' &&
            (status === 'completed' || errorCode === 'OCR_OUTPUT_TRUNCATED')).map(({ id }) => id) ?? []),
        ]).join(',')} locate={locate}
        target={documentTarget?.conversation === selected ? documentTarget : undefined} /> :
        <p className="muted">开始对话后，可在这里查看相关内容。</p>}
    </div>
    <div id="sidebar-questions" className="sidebar-content" role="tabpanel" aria-labelledby="sidebar-tab-questions" hidden={tab !== 'questions'}>
      {!selected ? <p className="muted">开始对话后，可在这里查看相关内容。</p> : !questions ? (
        error ? <p className="error" role="alert">无法加载问题列表。</p> : <p className="muted" role="status">正在加载问题…</p>
      ) : questions.length ? <ol className="question-list">
        {questions.map(({ id, content }) => <li key={id}>
          <button type="button" title={content} onClick={() => locate(id)}>{content}</button>
        </li>)}
      </ol> : <p className="sidebar-empty muted"><MessageSquare size={15} aria-hidden="true" /> 此对话暂无问题。</p>}
    </div>
  </aside>;
}
