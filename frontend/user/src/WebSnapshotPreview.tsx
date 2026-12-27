import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { AnswerMarkdown } from './AnswerMarkdown';
import type { Api, WebSource } from './conversations';
import { safeExternalLink } from './links';

type Snapshot = WebSource & { text: string; submittedInFull?: boolean; submittedExcerpts?: string[] };

export function WebSnapshotPreview({ api, conversation, turn, source, trigger, onClose }: {
  api: Api; conversation: string; turn: string; source: WebSource; trigger: HTMLButtonElement; onClose: () => void;
}) {
  const load = useCallback((signal: AbortSignal) =>
    api<Snapshot>(`/v1/conversations/${conversation}/web-snapshots/${source.snapshotId}?turn=${turn}`, { signal }),
  [api, conversation, source.snapshotId, turn]);
  return <WebSnapshotDialog load={load} source={source} trigger={trigger} onClose={onClose} />;
}

export function WebSnapshotDialog({ load, source, trigger, onClose }: {
  load: (signal: AbortSignal) => Promise<Snapshot>; source: WebSource; trigger: HTMLButtonElement; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const title = useId();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [excerpts, setExcerpts] = useState(false);
  const { url, fetchedAt, kind, clipped, captureMethod } = snapshot ?? source;
  const href = safeExternalLink(url);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    closeButton.current?.focus();
    return () => element.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError(false);
    void load(signal)
      .then((data) => { if (!signal.aborted) setSnapshot(data); })
      .catch(() => { if (!signal.aborted) setError(true); });
    return () => controller.abort();
  }, [load, attempt]);

  function changeView(value: boolean) {
    setExcerpts(value);
    reader.current?.scrollTo({ top: 0 });
  }

  function close() {
    dialog.current?.close();
    trigger.focus({ preventScroll: true });
    onClose();
  }

  return <dialog className="web-snapshot" ref={dialog} aria-labelledby={title} onCancel={(event) => {
    event.preventDefault();
    close();
  }}>
    <div className="web-snapshot-layout">
      <header className="web-snapshot-header">
        <div>
          <h2 id={title}>{snapshot?.title || source.title || url}</h2>
          <p>
            <span>{captureMethod === 'desktop_browser' ? '浏览器读取' : kind === 'search_summary' ? '搜索摘要' : '页面正文'}</span>
            {fetchedAt && <time dateTime={fetchedAt}>获取于 {new Date(fetchedAt).toLocaleString('zh-CN', { timeZoneName: 'short' })}</time>}
            {clipped && <span>抓取时已截断</span>}
          </p>
          {href && <a href={href} target="_blank" rel="noopener noreferrer">打开原网页 <ExternalLink size={14} aria-hidden="true" /></a>}
        </div>
        <button type="button" className="icon-button" ref={closeButton} aria-label="关闭网页资料" onClick={close}><X size={20} /></button>
      </header>
      {snapshot?.submittedExcerpts && <div className="web-snapshot-views" role="group" aria-label="阅读范围">
        <button type="button" aria-pressed={!excerpts} onClick={() => changeView(false)}>已保存资料</button>
        <button type="button" aria-pressed={excerpts} onClick={() => changeView(true)}>回答采用的段落</button>
      </div>}
      {snapshot?.submittedInFull && <p className="web-snapshot-submission">本轮回答采用了整份快照</p>}
      <div ref={reader} className="web-snapshot-reader" tabIndex={0} role="region" aria-label={excerpts ? '回答采用的段落' : '已保存资料'}>
        {error ? <>
          <p role="alert">无法加载这份网页资料。</p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)}>重新加载</button>
        </> : !snapshot ? <p role="status">正在加载网页资料…</p>
          : excerpts ? snapshot.submittedExcerpts?.map((text, index) =>
            <section className="web-snapshot-passage" key={index}><AnswerMarkdown externalOnly content={text} /></section>)
            : <AnswerMarkdown externalOnly content={snapshot.text} />}
      </div>
    </div>
  </dialog>;
}
