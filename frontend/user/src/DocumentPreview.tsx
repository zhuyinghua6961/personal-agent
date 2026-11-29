import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ChevronLeft, ChevronRight, Link } from 'lucide-react';
import type { Api } from './conversations';

type DocumentKind = 'pdf' | 'txt' | 'markdown' | 'image';
export type AttachmentDocument =
  | { kind: DocumentKind; status: 'unparsed' | 'queued' | 'parsing' }
  | { kind: DocumentKind; status: 'failed'; errorCode: string; errorMessage: string }
  | { kind: DocumentKind; status: 'ready'; segmentCount: number; pageCount?: number };

export type DocumentLocation = { conversation: string; attachment: string; source: string };

export function readDocumentLocation(): DocumentLocation | undefined {
  const query = new URLSearchParams(location.search);
  const conversation = query.get('conversation') ?? '';
  const attachment = query.get('attachment') ?? '';
  const source = query.get('source') ?? '';
  const id = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
  if (id.test(conversation) && id.test(attachment) && (!source || /^[pl][1-9]\d{0,7}-[1-9]\d{0,7}$/.test(source))) {
    return { conversation, attachment, source };
  }
}

type Segment = { ordinal: number; sourceId: string; text: string; page?: number; lineStart?: number; lineEnd?: number };
type SegmentList = { segments: Segment[]; nextAfter: number | null };

export function DocumentPreview({ api, path, name, document, targetedSource, conversation, attachment }: {
  api: Api; path: string; name: string; document: Extract<AttachmentDocument, { status: 'ready' }>;
  targetedSource?: string; conversation: string; attachment: string;
}) {
  const pages = document.pageCount;
  const last = pages ?? document.segmentCount;
  const [position, setPosition] = useState(1);
  const [requested, setRequested] = useState('1');
  const [source, setSource] = useState(targetedSource);
  const [after, setAfter] = useState(0);
  const [result, setResult] = useState<SegmentList | null>(null);
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState('');
  const [attempt, setAttempt] = useState(0);
  const targeted = useRef<HTMLElement | null>(null);
  const requestPosition = source ? 0 : position;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResult(null);
    setError('');
    setCopyStatus('');
    async function load() {
      try {
        if (source) {
          const { segment } = await api<{ segment: Segment }>(path + '/' + encodeURIComponent(source), { signal });
          signal.throwIfAborted();
          const located = segment.page ?? segment.ordinal;
          setPosition(located);
          setRequested(String(located));
          setResult({ segments: [segment], nextAfter: null });
        } else {
          const query = pages ? `page=${requestPosition}&after=${after}&limit=10` : `after=${requestPosition - 1}&limit=1`;
          const data = await api<SegmentList>(path + '?' + query, { signal });
          if (!signal.aborted) setResult(data);
        }
      } catch {
        if (!signal.aborted) setError('无法加载文档位置。');
      }
    }
    void load();
    return () => controller.abort();
    // A source lookup also updates the visible position. Its request stays keyed to the source.
  }, [api, path, pages, source, requestPosition, after, attempt]);

  useEffect(() => {
    if (source && result && targeted.current) {
      targeted.current.focus({ preventScroll: true });
      targeted.current.scrollIntoView({ block: 'nearest' });
    }
  }, [source, result]);

  function go(next: number) {
    setPosition(next);
    setRequested(String(next));
    setAfter(0);
    setSource(undefined);
  }

  async function copyLink(sourceId: string) {
    const url = new URL('/', location.origin);
    url.search = new URLSearchParams({ conversation, attachment, source: sourceId }).toString();
    try {
      await navigator.clipboard.writeText(url.href);
      setCopyStatus('来源链接已复制。');
    } catch {
      setCopyStatus('无法复制来源链接。');
    }
  }

  const unit = pages ? '页' : '段';
  return <section className="document-preview" aria-label={`文档预览 ${name}`}>
    <form className="document-navigation" onSubmit={(event) => {
      event.preventDefault();
      const next = Number(requested);
      if (Number.isInteger(next) && next >= 1 && next <= last) go(next);
    }}>
      <button type="button" className="icon-button" title={`上一${unit}`} aria-label={`上一${unit}`}
        disabled={position <= 1} onClick={() => go(position - 1)}><ChevronLeft size={16} /></button>
      <label>第 <input type="number" min="1" max={last} required aria-label={pages ? '页码' : '段落编号'}
        value={requested} onChange={(event) => setRequested(event.target.value)} /> / {last} {unit}</label>
      <button type="submit">跳转</button>
      <button type="button" className="icon-button" title={`下一${unit}`} aria-label={`下一${unit}`}
        disabled={position >= last} onClick={() => go(position + 1)}><ChevronRight size={16} /></button>
    </form>
    {error ? <div className="document-load-error">
      <span className="error" role="alert">{error}</span>
      <button type="button" onClick={() => setAttempt((value) => value + 1)}>重新加载</button>
    </div> : !result ? <p className="muted" role="status">正在加载文档…</p> : <>
      {!result.segments.length && <p className="muted">此页没有可提取的文本。</p>}
      {result.segments.map((segment) => {
        const label = segment.page ? `第 ${segment.page} 页` : segment.lineStart === segment.lineEnd
          ? `第 ${segment.lineStart} 行` : `第 ${segment.lineStart}–${segment.lineEnd} 行`;
        return <article key={segment.sourceId} ref={source === segment.sourceId ? targeted : undefined}
          tabIndex={-1} data-source-id={segment.sourceId} data-targeted={source === segment.sourceId}>
          <header>
            <small className="muted">{label}</small>
            <button type="button" className="icon-button" title="复制来源链接" aria-label={`复制来源链接 ${label}`}
              onClick={() => void copyLink(segment.sourceId)}><Link size={15} /></button>
          </header>
          <pre>{segment.text}</pre>
        </article>;
      })}
      {pages && source && <button type="button" onClick={() => go(position)}>查看整页文本</button>}
      {pages && result.nextAfter !== null && <button type="button" onClick={() => setAfter(result.nextAfter!)}>
        <ArrowDown size={16} /> 本页后续文本
      </button>}
    </>}
    {copyStatus && <small className="muted" role="status">{copyStatus}</small>}
  </section>;
}
