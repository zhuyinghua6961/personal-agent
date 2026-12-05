import { providerUsage, type CallStatus, type ModelMeasurement } from './model-usage.js';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { describeASRAudio } from './asr-audio.js';
import { isPublicAddress, type OutboundPolicy } from './outbound.js';

export const deepSeekOrigin = 'https://api.deepseek.com';
export const deepSeekBinding = { providerId: 'builtin-deepseek', origin: deepSeekOrigin };
export const toolKinds = ['ocr', 'search', 'fetch', 'asr'] as const;
type ToolKind = (typeof toolKinds)[number];
export const maxOCRImage = 3 * 1024 * 1024;

const querySchema = z.string().trim().refine((text) => [...text].length >= 1 && [...text].length <= 128);
const imageTypes = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' } as const;
const inputs = {
  ocr: z.strictObject({
    image: z.base64().min(4).max(maxOCRImage * 4 / 3),
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  }),
  search: z.strictObject({ query: querySchema, count: z.number().int().min(1).max(50).default(10) }),
  fetch: z.strictObject({ url: z.string().min(1).max(8192) }),
};

const ocrPage = z.object({ index: z.number().int().nonnegative(), text: z.string(), finish_reason: z.enum(['stop', 'length']) });
const ocrResult = z.object({ page_count: z.number().int().positive(), pages: z.array(ocrPage).min(1).max(1000) })
  .refine(({ page_count, pages }) => page_count === pages.length && pages.every(({ index }, position) => index === position));
const truncation = { truncated: z.boolean().optional(), finish_reason: z.string().optional() };
const searchResult = z.object({ results: z.array(z.object({
  title: z.string(), url: z.string(), snippet: z.string(), summary: z.string(), ...truncation,
})).max(50) });
const fetchResult = z.object({ title: z.string(), content: z.string(), ...truncation });
const asrResult = z.object({ request_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  text: z.string(), duration_ms: z.number().int().nonnegative().max(120_000) });
const errorResult = z.object({ error: z.object({ code: z.string().nullish(), type: z.string().nullish() }) });

class ToolError extends Error {
  constructor(readonly code: string) { super(code); }
}

function publicURL(value: string, limit: number) {
  if (value.length > limit || /[\u0000-\u0020\u007f]/u.test(value)) return undefined;
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > limit) return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (isIP(host) ? !isPublicAddress(host) : !host.includes('.') || /\.(local|localhost|internal|home|lan|test|invalid|onion)$/.test(host)) return undefined;
  return { url, host };
}

async function validateFetchURL(value: string, signal: AbortSignal) {
  const parsed = publicURL(value, 8192);
  if (!parsed) throw new ToolError('BUILTIN_URL_INVALID');
  if (!isIP(parsed.host)) {
    const addresses = await lookup(parsed.host, { all: true }).catch(() => []);
    signal.throwIfAborted();
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      throw new ToolError('BUILTIN_URL_INVALID');
    }
  }
  return parsed.url.href;
}

async function boundedJSON(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) throw new ToolError('BUILTIN_INVALID_RESPONSE');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) throw new ToolError('BUILTIN_RESPONSE_LIMIT');
      json += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    return JSON.parse(json + decoder.decode()) as unknown;
  } finally {
    signal.removeEventListener('abort', abort);
    abort();
  }
}

function upstreamCode(kind: ToolKind, status: number, upstream: string | null | undefined) {
  if (status === 429 || ['rate_limit_error', 'rate_limit_exceeded', 'too_many_requests'].includes(upstream ?? '')) return 'BUILTIN_RATE_LIMITED';
  if ([408, 504].includes(status) || upstream === 'gateway_timeout_error') return 'BUILTIN_TIMEOUT';
  if (status === 401 || upstream === 'authentication_error') return 'BUILTIN_AUTH_FAILED';
  if (kind === 'asr' && status === 400) return 'BUILTIN_INVALID_REQUEST';
  if (kind === 'asr' && status === 413) return 'ASR_FILE_TOO_LARGE';
  if (kind === 'fetch' && (status === 403 || status === 404)) return 'BUILTIN_FETCH_FAILED';
  if (status === 402 || upstream === 'insufficient_balance') return 'BUILTIN_INSUFFICIENT_BALANCE';
  if ([500, 502, 503].includes(status) || upstream === 'service_unavailable_error') return 'BUILTIN_UNAVAILABLE';
  return 'BUILTIN_UPSTREAM_ERROR';
}

export async function runBuiltinTool(kind: ToolKind, input: unknown, policy: OutboundPolicy,
  resolveKey: ((signal: AbortSignal) => Promise<string | undefined>) | undefined, caller: AbortSignal, timeoutMs: number, measure?: () => ModelMeasurement) {
  const deadline = AbortSignal.timeout(kind === 'ocr' ? 185_000 : kind === 'asr' ? 180_000 : Math.min(timeoutMs, 20_000));
  const signal = AbortSignal.any([caller, deadline]);
  let measurement: ModelMeasurement | undefined;
  let status: CallStatus = 'failed';
  try {
    let body: BodyInit;
    let count = 0;
    let targetURL = '';
    if (kind === 'ocr') {
      const request = inputs.ocr.safeParse(input);
      if (!request.success) throw new ToolError('BUILTIN_INVALID_REQUEST');
      const { image, mediaType } = request.data;
      const form = new FormData();
      form.set('file', new Blob([Buffer.from(image, 'base64')], { type: mediaType }), 'image.' + imageTypes[mediaType]);
      form.set('purpose', 'text_recognition');
      body = form;
    } else if (kind === 'asr') {
      if (!(input instanceof ArrayBuffer)) throw new ToolError('BUILTIN_INVALID_REQUEST');
      const audio = describeASRAudio(Buffer.from(input));
      if (audio.errorCode) throw new ToolError(audio.errorCode);
      const form = new FormData();
      form.set('file', new Blob([input], { type: audio.type }), audio.name);
      body = form;
    } else if (kind === 'search') {
      const request = inputs.search.safeParse(input);
      if (!request.success) throw new ToolError('BUILTIN_INVALID_REQUEST');
      count = request.data.count;
      body = JSON.stringify({ ...request.data, need_content: false });
    } else {
      const request = inputs.fetch.safeParse(input);
      if (!request.success) throw new ToolError('BUILTIN_URL_INVALID');
      targetURL = await validateFetchURL(request.data.url, signal);
      body = JSON.stringify({ url: targetURL });
    }
    const apiKey = await resolveKey?.(signal).catch(() => { throw new ToolError('BUILTIN_CREDENTIAL_UNAVAILABLE'); });
    if (!apiKey || apiKey.length > 8192 || !/^[\x21-\x7e]+$/.test(apiKey)) throw new ToolError('BUILTIN_KEY_REQUIRED');
    const headers = new Headers({ Authorization: 'Bearer ' + apiKey });
    if (typeof body === 'string') headers.set('Content-Type', 'application/json');
    measurement = measure?.();
    const response = await policy.fetchFor(deepSeekOrigin)(deepSeekOrigin + '/v1/tools/' + kind, {
      method: 'POST', headers, body, signal,
    });
    const payload = await boundedJSON(response, signal).catch((error: unknown) => {
      if (!response.ok) throw new ToolError(upstreamCode(kind, response.status, undefined));
      throw error;
    });
    if (measurement && payload && typeof payload === 'object') {
      measurement.usage = providerUsage(Reflect.get(payload, 'usage'));
    }
    const failure = errorResult.safeParse(payload);
    if (!response.ok || failure.success) {
      throw new ToolError(upstreamCode(kind, response.status, failure.data?.error.code ?? failure.data?.error.type));
    }

    const cleaned = (text: string) => text.replaceAll(apiKey, '[redacted]').replaceAll('\0', '').trim();
    const clean = (text: string, limit: number) => Array.from(cleaned(text)).slice(0, limit).join('');
    if (kind === 'ocr') {
      const { pages } = ocrResult.parse(payload);
      status = 'completed';
      return { pages: pages.map(({ index, text, finish_reason }) => ({
        index, text: clean(text.replace(/<｜box｜>[\s\S]*?<｜\/box｜>|<｜\/?ref｜>/gu, ''), 16_000),
        finishReason: finish_reason,
      })) };
    }
    if (kind === 'asr') {
      const { request_id, text, duration_ms } = asrResult.parse(payload);
      const transcript = text.replaceAll(apiKey, '[redacted]').replaceAll('\0', '').trim();
      const requestId = request_id.includes(apiKey) ? '[redacted]' : request_id;
      return transcript ? { requestId, text: transcript, durationMs: duration_ms } : { requestId, errorCode: 'ASR_EMPTY' };
    }
    if (kind === 'search') {
      const { results } = searchResult.parse(payload);
      return { returnedCount: results.length, sources: results.slice(0, count).flatMap((result) => {
        const parsed = publicURL(result.url, 2048);
        if (!parsed || parsed.url.href.includes(apiKey) || parsed.url.href.includes(encodeURIComponent(apiKey))) return [];
        const text = cleaned(result.summary) || cleaned(result.snippet);
        return [{ url: parsed.url.href, title: clean(result.title, 240) || parsed.host, text,
          ...((result.truncated || result.finish_reason === 'length') && { sourceClipped: true }) }];
      }) };
    }
    const { title, content, truncated, finish_reason } = fetchResult.parse(payload);
    const pageText = cleaned(content);
    return { sources: [{ url: targetURL, title: clean(title, 240) || new URL(targetURL).hostname, text: pageText,
      ...((truncated || finish_reason === 'length') && { sourceClipped: true }) }],
      ...(!pageText.length ? { errorCode: 'BUILTIN_EMPTY_PAGE' } : {}) };
  } catch (error) {
    if (caller.aborted) status = 'cancelled';
    if (deadline.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      status = 'timeout';
      return { errorCode: 'BUILTIN_TIMEOUT' };
    }
    if (error instanceof ToolError) return { errorCode: error.code };
    if (error instanceof z.ZodError || error instanceof SyntaxError) return { errorCode: 'BUILTIN_INVALID_RESPONSE' };
    return { errorCode: 'BUILTIN_UPSTREAM_ERROR' };
  } finally {
    await measurement?.finish(status);
  }
}
