import { z } from 'zod';
import { thinkingEffort, type ReasoningCapabilities } from '../../thinking.js';

const reportedReasoning = z.object({
  efforts: z.array(z.string()).optional(),
  modes: z.array(z.string()).optional(),
  summary: z.boolean().optional(),
});

function directoryReasoning(entry: { capabilities?: unknown; supported_reasoning_efforts?: unknown }): ReasoningCapabilities | undefined {
  const capabilities = z.object({ reasoning: z.unknown().optional() }).safeParse(entry.capabilities);
  const reasoning = capabilities.data?.reasoning;
  if (reasoning === false) return { efforts: [] };
  const declared = reportedReasoning.safeParse(reasoning ?? { efforts: entry.supported_reasoning_efforts }).data;
  if (!declared || (!declared.efforts && !declared.modes && declared.summary === undefined)) return;
  return {
    efforts: (declared.efforts ?? []).flatMap((effort) => {
      const parsed = thinkingEffort.safeParse(effort);
      return parsed.success ? [parsed.data] : [];
    }),
    modes: declared.modes?.filter((mode) => mode === 'enabled' || mode === 'disabled'),
    summary: declared.summary,
  };
}

const directoryPage = z.object({
  data: z.array(z.object({ id: z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/u), name: z.unknown().optional(),
    capabilities: z.unknown().optional(), supported_reasoning_efforts: z.unknown().optional() })),
  has_more: z.boolean().optional(),
  last_id: z.string().min(1).max(2048).nullish(),
  next_cursor: z.string().min(1).max(2048).nullish(),
  next: z.string().min(1).max(4096).nullish(),
});

async function readPage(response: Response) {
  if (!response.body) return { errorCode: 'MODEL_DIRECTORY_UNSUPPORTED' };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let raw = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) return { errorCode: 'MODEL_DIRECTORY_LIMIT' };
      raw += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const entry = directoryPage.safeParse(JSON.parse(raw + decoder.decode()));
    if (entry.success) return { page: entry.data };
  } catch {
    return { errorCode: 'MODEL_DIRECTORY_UNSUPPORTED' };
  }
  return { errorCode: 'MODEL_DIRECTORY_UNSUPPORTED' };
}

export async function listProviderModels(fetchProvider: typeof fetch, base: URL, apiKey: string, signal: AbortSignal) {
  const endpoint = new URL(base.href);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/models';
  let url = endpoint;
  const visited = new Set<string>();
  const models = new Map<string, string>();
  const reasoning = new Map<string, ReasoningCapabilities>();
  const tooLarge = { errorCode: 'MODEL_DIRECTORY_LIMIT' };
  while (visited.size < 50) {
    if (visited.has(url.href)) return tooLarge;
    visited.add(url.href);
    const response = await fetchProvider(url, { headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' }, signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if ([401, 403].includes(response.status)) return { errorCode: 'MODEL_CREDENTIAL_REJECTED' };
      if ([404, 405, 501].includes(response.status)) return { errorCode: 'MODEL_DIRECTORY_UNSUPPORTED' };
      return { errorCode: 'UPSTREAM_ERROR' };
    }
    const { page, errorCode } = await readPage(response);
    if (!page) return { errorCode };
    for (const entry of page.data) {
      const { id, name } = entry;
      const capabilities = directoryReasoning(entry);
      if (capabilities) reasoning.set(id, capabilities);
      const label = typeof name === 'string' ? name.trim() : '';
      const validLabel = label.length <= 200 && /^[^\x00-\x1f\x7f]+$/u.test(label);
      if (!models.has(id) || validLabel) models.set(id, validLabel ? label : id);
    }
    if (models.size > 10_000) return tooLarge;
    const nextLink = page.next ?? response.headers.get('link')?.match(/<([^>]+)>\s*;\s*rel\s*=\s*"?next"?(?=\s*[,;]|\s*$)/i)?.[1];
    if (nextLink) {
      try {
        const next = new URL(nextLink, url);
        if (next.origin !== endpoint.origin || next.pathname !== endpoint.pathname ||
            next.username || next.password || next.hash || next.href.length > 4096) return tooLarge;
        url = next;
      } catch {
        return tooLarge;
      }
    } else if (page.next_cursor || page.has_more) {
      const cursor = page.next_cursor ?? page.last_id ?? page.data.at(-1)?.id;
      if (!cursor) return tooLarge;
      url = new URL(url.href);
      url.searchParams.set(page.next_cursor ? 'cursor' : 'after', cursor);
    } else {
      if (!models.size) return { errorCode: 'MODEL_DIRECTORY_EMPTY' };
      const names = Object.fromEntries([...models].filter(([id, name]) => id !== name));
      return { models: [...models.keys()], ...(Object.keys(names).length && { names }), reasoning };
    }
  }
  return tooLarge;
}
