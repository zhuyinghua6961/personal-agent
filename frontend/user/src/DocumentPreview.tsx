import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ChevronLeft, ChevronRight, Link } from 'lucide-react';
import type { Api } from './conversations';

type DocumentKind = 'pdf' | 'txt' | 'markdown' | 'image' | 'docx' | 'pptx' | 'xlsx' | 'csv';
export type AttachmentDocument =
  | { kind: DocumentKind; status: 'unparsed' | 'queued' | 'parsing' }
  | { kind: DocumentKind; status: 'failed'; errorCode: string; errorMessage: string }
  | { kind: DocumentKind; status: 'ready'; segmentCount: number; pageCount?: number };

export type DocumentLocation = { conversation: string; attachment: string; source: string; cell?: string };

export function readDocumentLocation(): DocumentLocation | undefined {
  const query = new URLSearchParams(location.search);
  return parseDocumentLocation(query);
}

export function parseDocumentLocation(query: URLSearchParams): DocumentLocation | undefined {
  const conversation = query.get('conversation') ?? '';
  const attachment = query.get('attachment') ?? '';
  const source = query.get('source') ?? '';
  const cell = query.get('cell') ?? '';
  const id = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
  if (id.test(conversation) && id.test(attachment) && (!source || /^[pl][1-9]\d{0,7}-[1-9]\d{0,7}$/.test(source)) &&
    (!cell || (source && /^[A-Z]{1,3}[1-9]\d{0,6}$/.test(cell)))) {
    return { conversation, attachment, source, cell: cell || undefined };
  }
}

type Cell = { address: string; column: string; value: string; type: string; formula?: string; cached?: boolean; numberFormat?: string; dateSystem?: string };
const cellTypes: Record<string, string> = { text: '文本', number: '数值', date: '日期', boolean: '布尔值', error: '错误' };
type Segment = { ordinal: number; sourceId: string; text: string; page?: number; lineStart?: number; lineEnd?: number;
  location?: { label: string; sheet?: string; heading?: string[]; level?: number; cells?: Cell[]; header?: boolean }; };
type SegmentList = { segments: Segment[]; nextAfter: number | null };

export function DocumentPreview({ api, path, name, document, targetedSource, targetedCell, conversation, attachment }: {
  api: Api; path: string; name: string; document: Extract<AttachmentDocument, { status: 'ready' }>;
  targetedSource?: string; targetedCell?: string; conversation: string; attachment: string;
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
  const [slideImage, setSlideImage] = useState(false);
  const [slideFailed, setSlideFailed] = useState(false);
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
      const cell = targetedCell ? targeted.current.querySelector<HTMLElement>(`[data-cell="${targetedCell}"]`) : null;
      const destination = cell ?? targeted.current;
      destination.focus({ preventScroll: true });
      destination.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [source, result, targetedCell]);

  function go(next: number) {
    setPosition(next);
    setRequested(String(next));
    setAfter(0);
    setSlideImage(false);
    setSlideFailed(false);
    setSource(undefined);
  }

  async function copyLink(sourceId: string, cell?: string) {
    const url = new URL('/', location.origin);
    url.search = new URLSearchParams({ conversation, attachment, source: sourceId }).toString();
    if (cell) url.searchParams.set('cell', cell);
    try {
      await navigator.clipboard.writeText(url.href);
      setCopyStatus('来源链接已复制。');
    } catch {
      setCopyStatus('无法复制来源链接。');
    }
  }

  const tableDocument = document.kind === 'xlsx' || document.kind === 'csv';
  const unit = pages ? '页' : tableDocument ? '条' : '段';
  return <section className="document-preview" aria-label={`文档预览 ${name}`}>
    <form className="document-navigation" onSubmit={(event) => {
      event.preventDefault();
      const next = Number(requested);
      if (Number.isInteger(next) && next >= 1 && next <= last) go(next);
    }}>
      <button type="button" className="icon-button" title={`上一${unit}`} aria-label={`上一${unit}`}
        disabled={position <= 1} onClick={() => go(position - 1)}><ChevronLeft size={16} /></button>
      <label>第 <input type="number" min="1" max={last} required aria-label={pages ? '页码' : tableDocument ? '记录编号' : '段落编号'}
        value={requested} onChange={(event) => setRequested(event.target.value)} /> / {last} {unit}</label>
      <button type="submit">跳转</button>
      <button type="button" className="icon-button" title={`下一${unit}`} aria-label={`下一${unit}`}
        disabled={position >= last} onClick={() => go(position + 1)}><ChevronRight size={16} /></button>
    </form>
    {document.kind === 'pptx' && result && <div className="slide-preview">
      <button type="button" aria-expanded={slideImage} onClick={() => { setSlideImage(!slideImage); setSlideFailed(false); }}>
        {slideImage ? '收起幻灯片图像' : `查看第 ${position} 页图像`}
      </button>
      {slideImage && (slideFailed ? <p role="alert" className="error">无法显示这张幻灯片。下方仍可查看提取的内容。</p> :
        <img className="attachment-preview" src={path.replace(/segments$/, 'slide-image') + '?page=' + position}
          alt={`${name} 第 ${position} 页`} onError={() => setSlideFailed(true)} />)}
    </div>}
    {error ? <div className="document-load-error">
      <span className="error" role="alert">{error}</span>
      <button type="button" onClick={() => setAttempt((value) => value + 1)}>重新加载</button>
    </div> : !result ? <p className="muted" role="status">正在加载文档…</p> : <>
      {!result.segments.length && <p className="muted">此页没有可提取的文本。</p>}
      {result.segments.map((segment) => {
        const label = segment.location?.label ?? (segment.page ? `第 ${segment.page} 页` : segment.lineStart === segment.lineEnd
          ? `第 ${segment.lineStart} 行` : `第 ${segment.lineStart}–${segment.lineEnd} 行`);
        return <article key={segment.sourceId} ref={source === segment.sourceId ? targeted : undefined}
          tabIndex={-1} data-source-id={segment.sourceId} data-targeted={source === segment.sourceId}>
          <header>
            <small className="document-location">{label}</small>
            <button type="button" className="icon-button" title="复制来源链接" aria-label={`复制来源链接 ${label}`}
              onClick={() => void copyLink(segment.sourceId)}><Link size={15} /></button>
          </header>
          {!!segment.location?.heading?.length && <p className="document-heading-path">{segment.location.heading.join(' › ')}</p>}
          {segment.location?.cells?.length ? <table className="document-cells" aria-label={label}>
            <thead><tr><th scope="col">{segment.location.sheet ? '单元格' : '列'}</th><th scope="col">文件内容</th></tr></thead>
            <tbody>{(segment.location.sheet && targetedCell && source === segment.sourceId &&
              !segment.location.cells.some((cell) => cell.address === targetedCell)
              ? [...segment.location.cells, { address: targetedCell, column: targetedCell.replace(/[0-9]+$/, ''), value: '', type: 'blank' }]
              : segment.location.cells).map((cell) => {
              const cellLabel = segment.location?.sheet ? cell.address : cell.column || cell.address;
              const focused = !!source && targetedCell === cell.address;
              return <tr key={cell.address} data-cell={cell.address} data-targeted={focused} tabIndex={-1}>
                <th scope="row">{cellLabel}
                  {segment.location?.sheet && <button type="button" className="icon-button"
                    aria-label={`复制 ${cellLabel} 来源链接`} onClick={() => void copyLink(segment.sourceId, cell.address)}><Link size={13} /></button>}
                </th>
                <td>{cell.formula && <code>= {cell.formula}</code>}
                  {cell.formula ? <span>{cell.cached ? `文件保存的结果 ${cell.value || '（空）'}` : '文件未保存公式结果'}</span>
                    : <span>{cell.value || '（空）'}</span>}
                  {segment.location?.sheet && cell.type !== 'blank' && <small className="document-cell-type">
                    {cell.dateSystem ? `Excel ${cell.dateSystem} 日期序列` : cellTypes[cell.type]}
                    {cell.numberFormat && ` · ${cell.numberFormat}`}
                  </small>}
                </td>
              </tr>;
            })}</tbody>
          </table> : <pre>{segment.text}</pre>}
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
