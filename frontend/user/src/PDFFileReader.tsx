import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Minus, Plus, Search, X } from 'lucide-react';
import { AnnotationEditorType, AnnotationMode, getDocument, GlobalWorkerOptions, PasswordResponses, version, type PDFDocumentLoadingTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url';
import type { EventBus, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs';
import 'pdfjs-dist/web/pdf_viewer.css';
import { ApiError, type Request } from './conversations';
import { readerError } from './fileReaderTypes';

GlobalWorkerOptions.workerSrc = workerUrl;

export default function PDFFileReader({ url, data, loading, request, onError }: {
  url?: string; data?: Uint8Array; loading: string; request?: Request; onError: (message: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const pages = useRef<HTMLDivElement>(null);
  const viewer = useRef<PDFViewer | undefined>(undefined);
  const events = useRef<EventBus | undefined>(undefined);
  const searchBox = useRef<HTMLInputElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const searchPanel = useRef<HTMLFormElement>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [scale, setScale] = useState(100);
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState('');
  const [password, setPassword] = useState<{ update: (value: string) => void; incorrect: boolean }>();

  useEffect(() => {
    let task: PDFDocumentLoadingTask | undefined;
    const abort = new AbortController();
    const viewport = container.current!;
    const content = pages.current!;
    let failed = false;

    function fail(error: unknown) {
      if (abort.signal.aborted || failed) return;
      failed = true;
      if (error instanceof Error && error.name === 'ResponseException' && 'status' in error && typeof error.status === 'number') {
        if (error.status === 401 || error.status === 403) {
          if (url && request) void request(url, { method: 'HEAD', signal: abort.signal }).catch(() => undefined);
        }
        onError(readerError(new ApiError(error.status, '', '')));
      } else {
        onError(readerError(error));
      }
    }

    async function load() {
      const { EventBus, FindState, PDFFindController, PDFLinkService, PDFViewer } = await import('pdfjs-dist/web/pdf_viewer.mjs');
      if (abort.signal.aborted) return;
      const eventBus: EventBus = new EventBus();
      const linkService = new PDFLinkService({ eventBus });
      const findController = new PDFFindController({ eventBus, linkService });
      const instance = new PDFViewer({
        container: viewport, viewer: content, eventBus, linkService, findController,
        annotationMode: AnnotationMode.DISABLE, annotationEditorMode: AnnotationEditorType.DISABLE,
        maxCanvasPixels: 8 * 1024 * 1024,
      });
      linkService.setViewer(instance);
      viewer.current = instance;
      events.current = eventBus;

      eventBus.on('pagesinit', () => {
        instance.currentScaleValue = 'page-width';
        setTotal(instance.pagesCount);
      });
      eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => {
        setPage(pageNumber);
        setPageInput(String(pageNumber));
      });
      eventBus.on('scalechanging', ({ scale: value }: { scale: number }) => setScale(Math.round(value * 100)));
      eventBus.on('pagerendered', ({ error }: { error?: unknown }) => { if (error) fail(error); });
      eventBus.on('updatefindmatchescount', ({ matchesCount }: { matchesCount: { current: number; total: number } }) => {
        if (matchesCount.total) setMatches(matchesCount.current + ' / ' + matchesCount.total);
      });
      eventBus.on('updatefindcontrolstate', ({ state, matchesCount, rawQuery }: { state: number; matchesCount: { current: number; total: number }; rawQuery: string }) => {
        if (!rawQuery) setMatches('');
        else if (state === FindState.NOT_FOUND) setMatches('未找到');
        else if (matchesCount.total) setMatches(matchesCount.current + ' / ' + matchesCount.total);
      });

      const assets = new URL(import.meta.env.BASE_URL + 'assets/pdfjs-' + version + '/', window.location.origin).href;
      task = getDocument({
        ...(data ? { data: data.slice() } : { url }), cMapUrl: assets + 'cmaps/', standardFontDataUrl: assets + 'standard_fonts/',
        wasmUrl: assets + 'wasm/', iccUrl: assets + 'iccs/',
        useWasm: true, disableStream: true, disableAutoFetch: true, enableXfa: false,
      });
      task.onPassword = (update: (password: string) => void, reason: number) => {
        if (!abort.signal.aborted) setPassword({ update, incorrect: reason === PasswordResponses.INCORRECT_PASSWORD });
      };
      const document = await task.promise;
      if (abort.signal.aborted) return;
      linkService.setDocument(document);
      instance.setDocument(document);
    }

    void load().catch(fail);
    return () => {
      abort.abort();
      viewer.current?.setDocument(null);
      viewer.current = undefined;
      events.current = undefined;
      if (task) void task.destroy().catch(() => undefined);
    };
  }, [url, data, request, onError]);

  useEffect(() => {
    if (search) searchBox.current?.focus();
  }, [search]);

  function goTo(number: number) {
    if (!viewer.current || !Number.isInteger(number) || number < 1 || number > total) {
      setPageInput(String(page));
      return;
    }
    viewer.current.currentPageNumber = number;
  }

  function find(value: string, type: '' | 'again', previous = false) {
    events.current?.dispatch('find', {
      source: searchPanel.current, type, query: value, phraseSearch: true,
      caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: previous, matchDiacritics: false,
    });
    if (!value) setMatches('');
  }

  function closeSearch() {
    events.current?.dispatch('findbarclose', { source: searchPanel.current });
    setQuery('');
    setMatches('');
    setSearch(false);
    searchToggle.current?.focus();
  }

  return <>
    {total > 0 && <div className="file-reader-tools" role="group" aria-label="阅读工具">
      <div>
        <button type="button" className="icon-button" aria-label="上一页" title="上一页" disabled={page <= 1}
          onClick={() => goTo(page - 1)}><ChevronLeft size={16} /></button>
        <form className="file-reader-page-jump" onSubmit={(event) => { event.preventDefault(); goTo(Number(pageInput)); }}>
          <input type="number" inputMode="numeric" min={1} max={total} aria-label="跳转到页码" value={pageInput}
            onChange={(event) => setPageInput(event.target.value)} onBlur={() => setPageInput(String(page))} />
          <span>/ {total} 页</span>
        </form>
        <button type="button" className="icon-button" aria-label="下一页" title="下一页" disabled={page >= total}
          onClick={() => goTo(page + 1)}><ChevronRight size={16} /></button>
      </div>
      <div>
        <button type="button" className="icon-button" aria-label="缩小" title="缩小" onClick={() => viewer.current?.decreaseScale()}>
          <Minus size={16} /></button>
        <button type="button" className="file-reader-scale" aria-label={scale + '%，适应宽度'}
          title="适应宽度" onClick={() => { if (viewer.current) viewer.current.currentScaleValue = 'page-width'; }}>{scale}%</button>
        <button type="button" className="icon-button" aria-label="放大" title="放大" onClick={() => viewer.current?.increaseScale()}>
          <Plus size={16} /></button>
        <button type="button" ref={searchToggle} className="icon-button" aria-label="搜索文档" title="搜索文档"
          aria-expanded={search} aria-controls={search ? 'file-reader-search' : undefined}
          onClick={() => {
            if (search) closeSearch();
            else setSearch(true);
          }}><Search size={16} /></button>
      </div>
    </div>}
    {search && <form ref={searchPanel} id="file-reader-search" className="file-reader-search"
      onSubmit={(event) => { event.preventDefault(); find(query, 'again'); }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeSearch();
        }
      }}>
      <input ref={searchBox} type="search" placeholder="在文档内搜索" aria-label="在文档内搜索"
        value={query} onChange={(event) => { setQuery(event.target.value); find(event.target.value, ''); }} />
      <output aria-live="polite">{matches}</output>
      <button type="button" className="icon-button" aria-label="查找上一处" disabled={!query}
        onClick={() => find(query, 'again', true)}><ChevronUp size={16} /></button>
      <button type="submit" className="icon-button" aria-label="查找下一处" disabled={!query}><ChevronDown size={16} /></button>
      <button type="button" className="icon-button" aria-label="关闭搜索" onClick={closeSearch}><X size={16} /></button>
    </form>}
    <div className="file-reader-pdf">
      <div ref={container} className="file-reader-pdf-scroll" role="region" aria-label="文档页面" tabIndex={total ? 0 : -1}>
        <div className="pdfViewer" ref={pages} />
      </div>
      {!total && (password ? <form className="file-reader-state" onSubmit={(event) => {
        event.preventDefault();
        const value = new FormData(event.currentTarget).get('password');
        if (typeof value === 'string' && value) {
          setPassword(undefined);
          password.update(value);
        }
      }}>
        <label>{password.incorrect ? '密码不正确，请重试。' : '此 PDF 已加密。'}
          <input type="password" name="password" autoComplete="off" aria-label="PDF 密码" required />
        </label>
        <button type="submit">打开文档</button>
      </form> : <div className="file-reader-state" role="status">{loading}</div>)}
    </div>
  </>;
}
