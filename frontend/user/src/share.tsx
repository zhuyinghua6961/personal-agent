import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { initTheme } from '../../theme';
import { Brand } from './Brand';
import { SharedConversation, type SharedContent, type SharedFile } from './SharedConversation';
import '../../workspace.css';
import './conversation-share.css';

initTheme();

const shareAPI = '/v1/public/conversation-share';

function publicShareFetch(token: string, suffix = '', signal?: AbortSignal) {
  return fetch(shareAPI + suffix, {
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    headers: { Authorization: 'Bearer ' + token },
    signal,
  });
}

function SharePage() {
  const [token, setToken] = useState(() => location.hash.slice(1));
  const [content, setContent] = useState<SharedContent>();
  const [state, setState] = useState<'loading' | 'missing' | 'error' | 'ready'>('loading');
  const [retry, setRetry] = useState(0);
  const [downloading, setDownloading] = useState<number>();
  const [downloadError, setDownloadError] = useState('');

  useEffect(() => {
    const change = () => {
      setContent(undefined);
      setState('loading');
      setDownloadError('');
      setToken(location.hash.slice(1));
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);

  useEffect(() => {
    const request = new AbortController();
    const unavailable = () => { setContent(undefined); setState('missing'); };
    if (!/^[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(token)) {
      unavailable();
      return;
    }
    void publicShareFetch(token, '', request.signal).then(async (response) => {
      if (response.status === 404) return unavailable();
      if (!response.ok) throw new Error('Share unavailable');
      const result: SharedContent = await response.json();
      if (request.signal.aborted) return;
      setContent(result);
      setState('ready');
    }).catch(() => {
      if (!request.signal.aborted) setState('error');
    });
    return () => request.abort();
  }, [token, retry]);

  async function download(file: SharedFile) {
    setDownloadError('');
    setDownloading(file.index);
    try {
      const response = await publicShareFetch(token, '/files/' + file.index);
      if (!response.ok) throw new Error('File unavailable');
      const blob = await response.blob();
      if (blob.size !== file.size) throw new Error('Incomplete file');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.name;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      setDownloadError('文件无法下载，可能已移除或链接已失效。');
    } finally {
      setDownloading(undefined);
    }
  }

  return <main className="public-share">
    <Brand />
    {state === 'loading' && <p role="status">正在加载分享…</p>}
    {state === 'missing' && <h1>此分享已不可用</h1>}
    {state === 'error' && <div role="alert">无法加载分享。 <button type="button" onClick={() => {
      setState('loading');
      setRetry((value) => value + 1);
    }}>重试</button></div>}
    {content && state === 'ready' && <SharedConversation content={content} download={download} downloading={downloading} />}
    {downloadError && <p role="alert">{downloadError}</p>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<SharePage />);
