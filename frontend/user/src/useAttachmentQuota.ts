import { useCallback, useEffect, useState } from 'react';
import type { Api } from './conversations';

export type AttachmentQuota = { limit: number; remaining: number };

export function useAttachmentQuota(api: Api, conversationId: string, attachmentRevision: string) {
  const [result, setResult] = useState<{ conversationId: string; quota?: AttachmentQuota; error?: string }>();
  const [refreshes, setRefreshes] = useState(0);
  const refresh = useCallback(() => setRefreshes((count) => count + 1), []);

  useEffect(() => {
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    const query = conversationId ? '?conversationId=' + encodeURIComponent(conversationId) : '';
    void api<AttachmentQuota>('/v1/attachments/quota' + query, { signal: controller.signal }).then((quota) => {
      if (!controller.signal.aborted) setResult({ conversationId, quota });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ conversationId, error: '无法加载附件额度，请重试。' });
    });
    return () => controller.abort();
  }, [api, conversationId, attachmentRevision, refreshes]);

  return { ...(result?.conversationId === conversationId ? result : undefined), refresh };
}
