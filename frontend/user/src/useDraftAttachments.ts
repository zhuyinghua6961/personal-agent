import { useEffect, useRef, useState } from 'react';
import type { Api } from './conversations';

type Draft = { key: string; file: File; remote?: string; error?: string };
const path = '/v1/attachments/drafts';
export const MAX_DRAFT_ATTACHMENTS = 24;

export function useDraftAttachments(api: Api) {
  const [files, setFiles] = useState<Draft[]>([]);
  const jobs = useRef(new Map<string, AbortController>());
  useEffect(() => () => {
    for (const job of jobs.current.values()) job.abort();
    jobs.current.clear();
  }, []);

  async function upload(draft: Draft) {
    if (jobs.current.has(draft.key)) return;
    const controller = new AbortController();
    jobs.current.set(draft.key, controller);
    const update = (changes: Partial<Draft>) => setFiles((files) =>
      files.map((file) => file.key === draft.key ? { ...file, ...changes } : file));
    update({ error: undefined, remote: undefined });
    const body = new FormData();
    body.append('file', draft.file);
    try {
      const result = await api<{ id: string }>(path, { method: 'POST', body, headers: { 'Idempotency-Key': draft.key },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]) });
      if (!controller.signal.aborted) update({ remote: result.id });
    } catch (failure) {
      if (!controller.signal.aborted) update({ error: failure instanceof Error ? failure.message : '上传失败' });
    } finally {
      jobs.current.delete(draft.key);
      if (controller.signal.aborted) void discard(draft.key);
    }
  }

  function discard(key: string) {
    return api(path + '/' + key, { method: 'DELETE' }).catch(() => {});
  }

  function remove(draft: Draft) {
    jobs.current.get(draft.key)?.abort();
    setFiles((files) => files.filter(({ key }) => key !== draft.key));
    void discard(draft.key);
  }

  return {
    files, upload, remove,
    add(selection: ArrayLike<File>) {
      const added = Array.from(selection).slice(0, MAX_DRAFT_ATTACHMENTS - files.length).map((file) => ({ key: crypto.randomUUID(), file }));
      setFiles([...files, ...added]);
      for (const draft of added) void upload(draft);
    },
    clear(discardFiles: boolean) {
      if (discardFiles) for (const draft of files) remove(draft);
      setFiles([]);
    },
  };
}
