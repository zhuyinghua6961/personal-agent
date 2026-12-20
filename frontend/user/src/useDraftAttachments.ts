import { useEffect, useRef, useState } from 'react';
import type { Api } from './conversations';

type Draft = { key: string; file: File; remote?: string; error?: string; uploading?: boolean };
const path = '/v1/attachments/drafts';

export function useDraftAttachments(api: Api) {
  const [files, setFiles] = useState<Draft[]>([]);
  const jobs = useRef(new Map<string, AbortController>());
  useEffect(() => () => {
    for (const job of jobs.current.values()) job.abort();
    jobs.current.clear();
  }, []);

  useEffect(() => {
    const next = files.find(({ remote, error }) => !remote && !error);
    if (next && jobs.current.size === 0) void upload(next);
  }, [files, api]);

  async function upload(draft: Draft) {
    if (jobs.current.has(draft.key)) return;
    const controller = new AbortController();
    jobs.current.set(draft.key, controller);
    const update = (changes: Partial<Draft>) => setFiles((files) =>
      files.map((file) => file.key === draft.key ? { ...file, ...changes } : file));
    update({ uploading: true });
    const body = new FormData();
    body.append('file', draft.file);
    try {
      const result = await api<{ id: string }>(path, { method: 'POST', body, headers: { 'Idempotency-Key': draft.key },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]) });
      if (!controller.signal.aborted) update({ remote: result.id, uploading: false });
    } catch (failure) {
      if (!controller.signal.aborted) update({ error: failure instanceof Error ? failure.message : '上传失败', uploading: false });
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
    jobs.current.delete(draft.key);
    setFiles((files) => files.filter(({ key }) => key !== draft.key));
    void discard(draft.key);
  }

  return {
    files, remove,
    retry(draft: Draft) {
      setFiles((current) => current.map((file) => file.key === draft.key ? { ...file, error: undefined } : file));
    },
    add(selection: ArrayLike<File>) {
      const added = Array.from(selection, (file) => ({ key: crypto.randomUUID(), file }));
      setFiles((current) => [...current, ...added]);
    },
    clear(discardFiles: boolean) {
      if (discardFiles) for (const draft of files) remove(draft);
      setFiles([]);
    },
  };
}
