import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Eye, FolderOpen, MessageSquare, RefreshCw, Search, Trash2, X } from 'lucide-react';
import type { AgentFileSource } from '../../agent-activity';
import type { Api, EmailAttachmentSourceMeta } from './conversations';
import type { AttachmentDocument } from './DocumentPreview';
import { readerFormat, type OpenFileReader } from './fileReaderTypes';
import { FileTypeIcon, filePresentation } from './FileTypeIcon';

export interface LibraryFile {
  id: string;
  name: string;
  contentType: string;
  size: number;
  generated?: boolean;
  sourceKind?: 'uploaded' | 'generated' | 'email_attachment';
  sourceMeta?: EmailAttachmentSourceMeta;
  messageId?: string;
  agentSource?: AgentFileSource;
  createdAt: string;
  conversationId: string;
  conversationTitle: string;
  conversationArchived: boolean;
  document?: AttachmentDocument;
}

type SourceFilter = 'all' | 'generated' | 'uploaded' | 'email_attachment';
type KindFilter = 'all' | 'pdf' | 'word' | 'excel' | 'image' | 'markdown' | 'other';

const sourceOptions: { value: SourceFilter; label: string }[] = [
  { value: 'all', label: '全部文件' },
  { value: 'generated', label: '生成的文件' },
  { value: 'uploaded', label: '上传的文件' },
  { value: 'email_attachment', label: '邮件附件' },
];

const kindOptions: { value: KindFilter; label: string }[] = [
  { value: 'all', label: '全部类型' },
  { value: 'pdf', label: 'PDF' },
  { value: 'word', label: 'Word' },
  { value: 'excel', label: 'Excel / 表格' },
  { value: 'image', label: '图片' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'other', label: '其他' },
];

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function formatSize(size: number) {
  if (size < 1024) return `${size} B`;
  return size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 ** 2).toFixed(1)} MiB`;
}

function formatCreatedAt(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : timeFormatter.format(date);
}

export function FileLibrary({ api, openConversation, openFileReader, activeFileId }: {
  api: Api;
  openConversation: (conversationId: string, messageId?: string, source?: AgentFileSource) => void;
  openFileReader: OpenFileReader;
  activeFileId?: string;
}) {
  const [source, setSource] = useState<SourceFilter>('all');
  const [kind, setKind] = useState<KindFilter>('all');
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [files, setFiles] = useState<LibraryFile[]>([]);
  const [nextCursor, setNextCursor] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [deletingId, setDeletingId] = useState('');
  const [error, setError] = useState('');
  const [previewImage, setPreviewImage] = useState<LibraryFile | null>(null);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(queryInput.trim()), 240);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const load = useCallback(async (cursor?: string) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    if (cursor) setLoadingMore(true);
    else setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (source !== 'all') params.set('source', source);
      if (kind !== 'all') params.set('kind', kind);
      if (query) params.set('q', query);
      if (cursor) params.set('cursor', cursor);
      const path = '/v1/files' + (params.size ? '?' + params.toString() : '');
      const result = await api<{ files: LibraryFile[]; nextCursor?: string }>(path, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setFiles((current) => cursor ? [...current, ...result.files.filter((item) => !current.some((old) => old.id === item.id))] : result.files);
      setNextCursor(result.nextCursor ?? '');
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(failure instanceof Error ? failure.message : '无法加载文件库，请重试。');
      }
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
      if (!controller.signal.aborted) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [api, source, kind, query]);

  useEffect(() => {
    void load();
    return () => controllerRef.current?.abort();
  }, [load]);

  async function removeFile(file: LibraryFile) {
    if (deletingId) return;
    setDeletingId(file.id);
    setError('');
    try {
      await api(`/v1/conversations/${file.conversationId}/files/${file.id}`, { method: 'DELETE' });
      setFiles((current) => current.filter((item) => item.id !== file.id));
      if (previewImage?.id === file.id) setPreviewImage(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '删除文件失败，请重试。');
    } finally {
      setDeletingId('');
    }
  }

  return <section className="file-library" aria-label="文件库">
    <header className="file-library-header">
      <div>
        <h2>文件库</h2>
        <p className="muted">统一查看各对话中生成与上传的文件，支持在线预览、下载或跳转到原对话。</p>
      </div>
      <button type="button" className="icon-button" aria-label="刷新文件库" title="刷新文件库"
        disabled={loading || loadingMore} onClick={() => void load()}>
        <RefreshCw size={16} aria-hidden="true" />
      </button>
    </header>

    <div className="file-library-controls">
      <div className="file-library-search">
        <Search size={15} className="file-library-search-icon" aria-hidden="true" />
        <input type="search" aria-label="搜索文件名" placeholder="按文件名搜索…"
          value={queryInput} onChange={(event) => setQueryInput(event.target.value)} />
        {queryInput && <button type="button" className="icon-button" aria-label="清空搜索"
          onClick={() => { setQueryInput(''); setQuery(''); }}><X size={14} aria-hidden="true" /></button>}
      </div>
      <div className="file-library-tabs" role="tablist" aria-label="文件来源">
        {sourceOptions.map((option) => (
          <button key={option.value} type="button" role="tab" aria-selected={source === option.value}
            className={source === option.value ? 'file-filter-chip active' : 'file-filter-chip'}
            onClick={() => setSource(option.value)}>{option.label}</button>
        ))}
      </div>
      <div className="file-library-kinds" role="group" aria-label="文件类型">
        {kindOptions.map((option) => (
          <button key={option.value} type="button" aria-pressed={kind === option.value}
            className={kind === option.value ? 'file-filter-chip active' : 'file-filter-chip'}
            onClick={() => setKind(option.value)}>{option.label}</button>
        ))}
      </div>
    </div>

    {error && <p className="error" role="alert">{error}</p>}

    {previewImage && <div className="file-library-image-preview" role="region" aria-label={`图片预览 ${previewImage.name}`}>
      <div className="file-library-image-preview-bar">
        <span>{previewImage.name}</span>
        <button type="button" className="icon-button" aria-label="关闭图片预览" onClick={() => setPreviewImage(null)}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <img src={`/v1/conversations/${previewImage.conversationId}/files/${previewImage.id}?inline=1`}
        alt={previewImage.name} loading="lazy" />
    </div>}

    {loading && <p className="muted file-library-state" role="status">正在加载文件库…</p>}

    {!loading && !error && files.length === 0 && <div className="file-library-empty">
      <FolderOpen size={32} aria-hidden="true" />
      <p>{query || source !== 'all' || kind !== 'all' ? '没有符合筛选条件的文件。' : '暂无文件，对话中上传附件或生成的文档都会自动汇总在这里。'}</p>
    </div>}

    {!loading && files.length > 0 && <div className="file-library-table-wrap" tabIndex={0} role="region" aria-label="文件列表">
      <table className="file-library-table">
        <thead>
          <tr>
            <th scope="col">文件名</th>
            <th scope="col">来源</th>
            <th scope="col">所属对话</th>
            <th scope="col">大小 / 时间</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {files.map((file) => {
            const readable = readerFormat({ id: file.id, name: file.name });
            const isImage = imageTypes.has(file.contentType);
            const downloadHref = `/v1/conversations/${file.conversationId}/files/${file.id}`;
            return <tr key={file.id}>
              <th scope="row" className="file-library-name-cell">
                <FileTypeIcon type={filePresentation(file.name, file.document?.kind)} />
                {readable ? (
                  <button type="button" className="reader-file-button" title={file.name}
                    aria-expanded={activeFileId === file.id}
                    onClick={(event) => openFileReader({
                      id: file.id, name: file.name, size: file.size, conversationId: file.conversationId,
                    }, event.currentTarget)}>
                    {file.name}
                  </button>
                ) : isImage ? (
                  <button type="button" className="reader-file-button" title={file.name}
                    onClick={() => setPreviewImage((current) => current?.id === file.id ? null : file)}>
                    {file.name}
                  </button>
                ) : (
                  <span className="file-library-plain-name" title={file.name}>{file.name}</span>
                )}
              </th>
              <td data-label="来源">
                {file.sourceKind === 'email_attachment' ? (
                  <span className="status-pill" data-tone="info"
                    title={file.sourceMeta?.emailSubject ? `来自邮箱 ${file.sourceMeta.mailboxEmail ?? ''} · 邮件「${file.sourceMeta.emailSubject}」` : '邮件附件'}>
                    邮件附件
                  </span>
                ) : (
                  <span className="status-pill" data-tone={file.generated ? 'success' : undefined}>
                    {file.generated ? '生成' : '上传'}
                  </span>
                )}
              </td>
              <td data-label="所属对话">
                <button type="button" className="file-library-conversation-link"
                  title={file.conversationTitle}
                  onClick={() => openConversation(file.conversationId, file.messageId ?? file.agentSource?.messageId, file.agentSource)}>
                  <MessageSquare size={14} aria-hidden="true" />
                  <span>{file.conversationTitle || '未命名对话'}</span>
                </button>
              </td>
              <td data-label="大小 / 时间" className="muted file-library-meta">
                <span>{formatSize(file.size)}</span>
                {file.createdAt && <> · <span>{formatCreatedAt(file.createdAt)}</span></>}
              </td>
              <td data-label="操作">
                <div className="file-library-actions">
                  {(readable || isImage) && <button type="button" className="icon-button" title="预览" aria-label={`预览 ${file.name}`}
                    onClick={(event) => {
                      if (readable) {
                        openFileReader({ id: file.id, name: file.name, size: file.size, conversationId: file.conversationId }, event.currentTarget);
                      } else {
                        setPreviewImage((current) => current?.id === file.id ? null : file);
                      }
                    }}>
                    <Eye size={16} aria-hidden="true" />
                  </button>}
                  <a className="icon-button" href={downloadHref} download={file.name} title="下载文件" aria-label={`下载 ${file.name}`}>
                    <Download size={16} aria-hidden="true" />
                  </a>
                  <button type="button" className="icon-button danger-icon" title="删除文件" aria-label={`删除 ${file.name}`}
                    disabled={deletingId === file.id} onClick={() => void removeFile(file)}>
                    <Trash2 size={16} aria-hidden="true" />
                  </button>
                </div>
              </td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>}

    {!loading && nextCursor && <div className="file-library-more">
      <button type="button" disabled={loadingMore} onClick={() => void load(nextCursor)}>
        {loadingMore ? '正在加载更多…' : '加载更多'}
      </button>
    </div>}
  </section>;
}
