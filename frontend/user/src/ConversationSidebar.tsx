import { useEffect, useRef, useState } from 'react';
import { Bot, Download, FileImage, FileText, Files, FolderOpen, List, LocateFixed, Mail, MessageSquare, PanelRightClose, RefreshCw, RotateCw, Trash2, Upload } from 'lucide-react';
import { ConversationAgents } from './ConversationAgents';
import { FileTypeIcon, filePresentation } from './FileTypeIcon';
import { keepDrawerFocus } from './drawerFocus';
import { readerFormat, type OpenFileReader } from './fileReaderTypes';
import type { Api, EmailAttachmentSourceMeta, Message } from './conversations';
import type { AttachmentQuota } from './useAttachmentQuota';
import { DocumentPreview, type AttachmentDocument, type DocumentLocation } from './DocumentPreview';

import type { AgentFileSource, AgentThreadTarget } from '../../agent-activity';

type ConversationFile = { id: string; name: string; contentType: string; size: number; document?: AttachmentDocument; generated?: boolean; sourceKind?: 'uploaded' | 'generated' | 'email_attachment'; sourceMeta?: EmailAttachmentSourceMeta; messageId?: string; agentSource?: AgentFileSource };
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const documentStatus = { unparsed: '未解析', queued: '等待解析', parsing: '解析中', ready: '可预览', failed: '解析失败' };

function fileSize(size: number) {
  if (size < 1024) return `${size} B`;
  return size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

type PendingFileLoad = { controller: AbortController; manual: boolean; refreshQueued: boolean };

type QuotaProps = { quota?: AttachmentQuota; quotaError?: string; refreshQuota: () => void };

function ConversationFiles({ conversationId, api, active, target, messageRevision, fileRevision, locate, locateAgent, openFileReader, activeFileId, quota, quotaError, refreshQuota }: {
  conversationId: string; api: Api; active: boolean; target?: DocumentLocation; messageRevision?: string; fileRevision: number; locate: (id: string) => void; locateAgent: (source: AgentFileSource, trigger: HTMLButtonElement) => void;
  openFileReader: OpenFileReader; activeFileId?: string;
} & QuotaProps) {
  const [files, setFiles] = useState<ConversationFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pendingUpload, setPendingUpload] = useState<File>();
  const picker = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const canUpload = !busy && !loading && !!quota?.remaining;
  const [preview, setPreview] = useState(target?.attachment ?? '');
  const [source, setSource] = useState(target?.source);
  const [previewFailed, setPreviewFailed] = useState(false);
  const pending = useRef<PendingFileLoad | null>(null);
  const previousRevision = useRef({ messageRevision, fileRevision });
  const root = '/v1/conversations/' + conversationId + '/files';

  async function load(manual = true) {
    if (!manual && pending.current?.manual) {
      pending.current.refreshQueued = true;
      return;
    }
    pending.current?.controller.abort();
    const controller = new AbortController();
    const request: PendingFileLoad = { controller, manual, refreshQueued: false };
    pending.current = request;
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
      if (pending.current === request) {
        pending.current = null;
        if (!controller.signal.aborted) {
          if (manual) setLoading(false);
          if (request.refreshQueued) void load(false);
        }
      }
    }
  }

  useEffect(() => {
    void load();
    return () => pending.current?.controller.abort();
  }, [api, root, active]);

  useEffect(() => {
    const previous = previousRevision.current;
    const messagesChanged = previous.messageRevision !== undefined && messageRevision !== undefined &&
      previous.messageRevision !== messageRevision;
    if (messagesChanged || previous.fileRevision !== fileRevision) void load(false);
    previousRevision.current = { messageRevision, fileRevision };
  }, [messageRevision, fileRevision]);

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

  function upload(file: File) {
    if (!canUpload) return;
    setPendingUpload(file);
    uploadButton.current?.focus();
    void mutate(async () => {
      const body = new FormData();
      body.append('file', file);
      try {
        const saved = await api<ConversationFile>(root, { method: 'POST', body });
        setFiles((current) => [...current.filter(({ id }) => id !== saved.id), saved]);
        setPendingUpload(undefined);
      } finally {
        refreshQuota();
      }
    });
  }

  function togglePreview(id: string) {
    setPreview(preview === id ? '' : id);
    setPreviewFailed(false);
    setSource(undefined);
  }

  function list(items: ConversationFile[]) {
    return <ul className="attachment-list">
      {items.map(({ id, name, contentType, size, document, generated, messageId, agentSource }) => <li key={id}>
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
            {agentSource?.sessionId ? <button type="button" className="icon-button" aria-label={`定位 ${name} 的来源子线程`}
              title="定位来源子线程" onClick={(event) => locateAgent(agentSource, event.currentTarget)}><LocateFixed size={16} /></button>
              : (messageId || agentSource?.messageId) && <button type="button" className="icon-button"
                aria-label={`定位 ${name} 的来源消息`} title="定位来源消息"
                onClick={() => locate(messageId ?? agentSource!.messageId!)}><LocateFixed size={16} /></button>}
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
                refreshQuota();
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
      <div className="attachment-actions">
        <input ref={picker} type="file" hidden aria-label="选择要直接上传的文件" onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) upload(file);
          event.target.value = '';
        }} />
        <button ref={uploadButton} type="button" className="icon-button" aria-disabled={!canUpload}
          aria-label="上传文件" title="上传文件" onClick={() => { if (canUpload) picker.current?.click(); }}><Upload size={16} /></button>
        <button type="button" className="icon-button" disabled={busy || loading} aria-label="刷新文件列表" title="刷新文件列表"
          onClick={() => { refreshQuota(); void load(); }}><RefreshCw size={16} /></button>
      </div>
    </div>
    <p className="muted" role={quotaError ? 'alert' : 'status'}>
      {quota ? `会话上限 ${quota.limit} 个，剩余 ${quota.remaining} 个` : quotaError || '正在加载附件额度…'}
    </p>
    {pendingUpload && !busy && <button type="button" className="attachment-upload-retry" disabled={!canUpload} onClick={() => upload(pendingUpload)}>
      <RotateCw size={14} aria-hidden="true" /> 重试上传 {pendingUpload.name}
    </button>}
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

const sidebarTabs = [
  { id: 'files', label: '文件', Icon: Files },
  { id: 'questions', label: '问题', Icon: List },
  { id: 'agents', label: '子 Agent', Icon: Bot },
] as const;
export type SidebarTab = typeof sidebarTabs[number]['id'];

export function ConversationSidebar({ selected, api, messages, error, close, locate, hidden, drawer, documentTarget, openFileReader, activeFileId, quota, quotaError, refreshQuota, tab, setTab, agents, agentRevision, fileRevision, agentTarget, locateAgent }: {
  selected: string; api: Api; messages?: Message[]; error: string;
  close: () => void; locate: (id: string) => void; hidden: boolean; drawer: boolean;
  documentTarget?: DocumentLocation; openFileReader: OpenFileReader; activeFileId?: string;
  tab: SidebarTab; setTab: (tab: SidebarTab) => void;
  agents: React.ComponentProps<typeof ConversationAgents>['live']; agentRevision: number; fileRevision: number;
  agentTarget?: AgentThreadTarget; locateAgent: (source: AgentFileSource, trigger: HTMLButtonElement) => void;
} & QuotaProps) {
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
        const index = sidebarTabs.findIndex(({ id }) => id === tab);
        const last = sidebarTabs.length - 1;
        const offset = event.key === 'ArrowLeft' ? last : 1;
        const next = sidebarTabs[event.key === 'Home' ? 0 : event.key === 'End' ? last : (index + offset) % sidebarTabs.length].id;
        setTab(next);
        document.getElementById('sidebar-tab-' + next)?.focus();
      }}>
        {sidebarTabs.map(({ id, label, Icon }) => <button key={id} id={'sidebar-tab-' + id}
          role="tab" aria-controls={'sidebar-' + id} aria-selected={tab === id}
          tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}><Icon size={16} aria-hidden="true" /> {label}</button>)}
      </div>
    </div>
    <div id="sidebar-files" className="sidebar-content" role="tabpanel" aria-labelledby="sidebar-tab-files" hidden={tab !== 'files'}>
      {selected ? <ConversationFiles key={selected} conversationId={selected} api={api} active={!hidden && tab === 'files'} openFileReader={openFileReader} activeFileId={activeFileId}
        quota={quota} quotaError={quotaError} refreshQuota={refreshQuota} fileRevision={fileRevision} messageRevision={messages?.flatMap(({ attachments, artifacts, steps }) => [
          ...(attachments?.map(({ id }) => id) ?? []),
          ...(artifacts?.map(({ id }) => id) ?? []),
          ...(steps?.filter(({ kind, status, errorCode }) => kind === 'ocr' &&
            (status === 'completed' || errorCode === 'OCR_OUTPUT_TRUNCATED')).map(({ id }) => id) ?? []),
        ]).join(',')} locate={locate} locateAgent={locateAgent}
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
    <div id="sidebar-agents" className="sidebar-content" role="tabpanel" aria-labelledby="sidebar-tab-agents" hidden={tab !== 'agents'}>
      {selected ? <ConversationAgents key={selected} conversationId={selected} api={api} live={agents}
        target={agentTarget} revision={agentRevision} visible={!hidden && tab === 'agents'} /> :
        <p className="muted">开始对话后，可在这里查看子 Agent。</p>}
    </div>
  </aside>;
}
