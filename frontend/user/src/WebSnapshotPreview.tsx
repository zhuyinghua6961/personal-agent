import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../dialog';
import { AnswerMarkdown } from './AnswerMarkdown';
import type { Api, WebSource } from './conversations';
import { safeExternalLink } from './links';
import { formatBrowserSnapshotParagraphs, webSourceCaptureLabel } from './webSourceFormat';

type Snapshot = WebSource & { text: string; submittedInFull?: boolean; submittedExcerpts?: string[] };
type SnapshotImage = { mime: string; bytes: Uint8Array };
type SnapshotViewMode = 'full' | 'excerpts' | 'screenshot';

export function WebSnapshotPreview({ api, conversation, turn, source, trigger, onClose }: {
  api: Api; conversation: string; turn: string; source: WebSource; trigger: HTMLButtonElement; onClose: () => void;
}) {
  const load = useCallback((signal: AbortSignal) =>
    api<Snapshot>(`/v1/conversations/${conversation}/web-snapshots/${source.snapshotId}?turn=${turn}`, { signal }),
  [api, conversation, source.snapshotId, turn]);
  return <WebSnapshotDialog key={source.snapshotId ?? source.url} load={load} source={source} trigger={trigger} onClose={onClose} />;
}

function SnapshotBody({ text, plain }: { text: string; plain: boolean }) {
  if (!plain) return <AnswerMarkdown externalOnly content={text} />;
  const paragraphs = formatBrowserSnapshotParagraphs(text);
  if (!paragraphs.length) return <p className="muted">快照没有可显示的正文内容。</p>;
  return <div className="web-snapshot-plaintext">
    {paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
  </div>;
}

export function WebSnapshotDialog({ load, loadScreenshot, source, trigger, onClose }: {
  load: (signal: AbortSignal) => Promise<Snapshot>;
  loadScreenshot?: (signal: AbortSignal) => Promise<SnapshotImage | null>;
  source: WebSource;
  trigger: HTMLButtonElement;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const closingRef = useRef(false);
  const triggerRef = useRef(trigger);
  const onCloseRef = useRef(onClose);
  triggerRef.current = trigger;
  onCloseRef.current = onClose;

  const title = useId();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [viewMode, setViewMode] = useState<SnapshotViewMode>('full');
  const [screenshotUrl, setScreenshotUrl] = useState<string>();
  const { url, fetchedAt, kind, clipped, captureMethod } = snapshot ?? source;
  const href = safeExternalLink(url);
  const isBrowserPlainText = captureMethod === 'desktop_browser';

  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    dialog.current?.close();
    triggerRef.current?.focus({ preventScroll: true });
    onCloseRef.current();
  }, []);

  useEffect(() => {
    const element = dialog.current!;
    closingRef.current = false;
    element.showModal();
    closeButton.current?.focus();
    return () => element.close();
  }, []);

  useEffect(() => bindDialogLightDismiss(dialog.current!, close), [close]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    setSnapshot(undefined);
    setViewMode('full');
    void load(signal)
      .then((data) => { if (!signal.aborted) setSnapshot(data); })
      .catch((failure: unknown) => {
        if (signal.aborted) return;
        const message = failure instanceof Error && failure.message.trim() ? failure.message.trim() : '';
        setError(message || '无法加载这份网页资料。');
      });
    return () => controller.abort();
  }, [load, attempt]);

  useEffect(() => {
    if (!loadScreenshot) {
      setScreenshotUrl(undefined);
      return;
    }
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void loadScreenshot(controller.signal)
      .then((image) => {
        if (controller.signal.aborted || !image || !image.bytes.byteLength) return;
        const copy = new Uint8Array(image.bytes.byteLength);
        copy.set(image.bytes);
        objectUrl = URL.createObjectURL(new Blob([copy], { type: image.mime || 'image/jpeg' }));
        setScreenshotUrl(objectUrl);
      })
      .catch(() => {
        // Optional local screenshot preview fails silently.
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setScreenshotUrl(undefined);
    };
  }, [loadScreenshot]);

  function changeView(next: SnapshotViewMode) {
    setViewMode(next);
    reader.current?.scrollTo({ top: 0 });
  }

  const showViewSwitcher = Boolean(snapshot?.submittedExcerpts || screenshotUrl);
  const readerLabel = viewMode === 'screenshot' ? '页面截图' : viewMode === 'excerpts' ? '回答采用的段落' : '已保存资料';

  return <dialog className="web-snapshot" ref={dialog} aria-labelledby={title} onCancel={(event) => {
    event.preventDefault();
    close();
  }}>
    <div className="web-snapshot-layout">
      <header className="web-snapshot-header">
        <div className="web-snapshot-heading">
          <h2 id={title}>{snapshot?.title || source.title || url}</h2>
          <p className="web-snapshot-meta">
            <span className="web-snapshot-badge" data-method={captureMethod ?? kind ?? 'page_body'}>
              {webSourceCaptureLabel({ captureMethod, kind })}
            </span>
            {fetchedAt && <time dateTime={fetchedAt}>获取于 {new Date(fetchedAt).toLocaleString('zh-CN', { timeZoneName: 'short' })}</time>}
            {clipped && <span>抓取时已截断</span>}
          </p>
          {(url || href) && <div className="web-snapshot-source-row">
            {url && <span className="web-snapshot-url" title={url}>{url}</span>}
            {href && <a className="web-snapshot-open" href={href} target="_blank" rel="noopener noreferrer">打开原网页 <ExternalLink size={14} aria-hidden="true" /></a>}
          </div>}
        </div>
        <button type="button" className="icon-button" ref={closeButton} aria-label="关闭网页资料" onClick={close}>
          <X size={20} aria-hidden="true" />
        </button>
      </header>
      {showViewSwitcher && <div className="web-snapshot-views" role="group" aria-label="阅读范围">
        <button type="button" aria-pressed={viewMode === 'full'} onClick={() => changeView('full')}>已保存资料</button>
        {snapshot?.submittedExcerpts && (
          <button type="button" aria-pressed={viewMode === 'excerpts'} onClick={() => changeView('excerpts')}>回答采用的段落</button>
        )}
        {screenshotUrl && (
          <button type="button" aria-pressed={viewMode === 'screenshot'} onClick={() => changeView('screenshot')}>页面截图</button>
        )}
      </div>}
      {snapshot?.submittedInFull && viewMode !== 'screenshot' && <p className="web-snapshot-submission">本轮回答采用了整份快照</p>}
      <div ref={reader} className="web-snapshot-reader" tabIndex={0} role="region" aria-label={readerLabel}>
        {viewMode === 'screenshot' && screenshotUrl ? (
          <figure className="web-snapshot-screenshot">
            <img src={screenshotUrl} alt={snapshot?.title || source.title || '网页页面截图'} />
            <figcaption className="muted">本机留存的页面视口截图（未上传至云端）</figcaption>
          </figure>
        ) : error ? <div className="web-snapshot-error">
          <p role="alert">{error === '无法加载这份网页资料。' ? error : `无法加载这份网页资料：${error}`}</p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)}>重新加载</button>
        </div> : !snapshot ? <p role="status">正在加载网页资料…</p>
          : viewMode === 'excerpts' ? snapshot.submittedExcerpts?.map((text, index) =>
            <section className="web-snapshot-passage" key={index}><SnapshotBody text={text} plain={isBrowserPlainText} /></section>)
            : <SnapshotBody text={snapshot.text} plain={isBrowserPlainText} />}
      </div>
    </div>
  </dialog>;
}
