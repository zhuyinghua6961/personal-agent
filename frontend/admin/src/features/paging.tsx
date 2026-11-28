import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type AdminApi, type Page, errorMessage } from '../api';

export function usePage<T>(api: AdminApi, path: string, filters: string) {
  const [history, setHistory] = useState<string[]>([]);
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState<Page<T> | null>(null);
  const [error, setError] = useState('');
  const cursor = history.at(-1);
  useEffect(() => {
    const params = new URLSearchParams(filters);
    if (cursor) params.set('cursor', cursor);
    const controller = new AbortController();
    setPage(null);
    setError('');
    void api<Page<T>>(`${path}?${params}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setPage(result); })
      .catch((failure: unknown) => { if (!controller.signal.aborted) setError(errorMessage(failure)); });
    return () => controller.abort();
  }, [api, path, filters, cursor, version]);
  return {
    page, error,
    previous: history.length ? () => setHistory(history.slice(0, -1)) : undefined,
    next: page?.nextCursor ? () => setHistory([...history, page.nextCursor!]) : undefined,
    refresh: () => setVersion((current) => current + 1),
    reset: () => { setHistory([]); setVersion((current) => current + 1); },
    number: history.length + 1,
  };
}

export function Pager({ previous, next, number }: { previous?: () => void; next?: () => void; number: number }) {
  return <div className="pager">
    <button aria-label="上一页" title="上一页" className="icon-button" disabled={!previous} onClick={previous}><ChevronLeft size={18} /></button>
    <span>第 {number} 页</span>
    <button aria-label="下一页" title="下一页" className="icon-button" disabled={!next} onClick={next}><ChevronRight size={18} /></button>
  </div>;
}
