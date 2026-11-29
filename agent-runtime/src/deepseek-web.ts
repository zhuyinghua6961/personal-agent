import { publicReasoning } from './public-reasoning.js';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { z } from 'zod';
import { apiError, upstreamErrorCode } from './contracts.js';
import { thinkingParameters } from './thinking.js';
import type { ModelStreamOptions } from './provider.js';

const search = 'deepseek_web_search';
const read = 'deepseek_read_url';
const sourceSchema = z.object({ url: z.string(), title: z.string().optional() });
const callSchema = z.object({
  id: z.string().max(200),
  type: z.enum([search, read]),
  action: z.object({ type: z.enum(['search', 'read_link', 'open_page', 'find_in_page']) }),
  status: z.enum(['completed', 'failed']).optional(),
  page: sourceSchema.optional(),
  sources: z.array(sourceSchema).optional(),
});
const annotationSchema = z.object({
  type: z.literal('url_citation'),
  url_citation: sourceSchema.extend({ start_index: z.number().int().nonnegative(), end_index: z.number().int().nonnegative() }),
});
const choiceSchema = z.object({
  delta: z.object({
    content: z.string().nullish(),
    reasoning_status: z.unknown().optional(),
    reasoning_summary: z.unknown().optional(),
    annotations: z.array(z.unknown()).nullish(),
    server_tool_calls: z.array(z.object({ calls: z.array(z.unknown()) })).nullish(),
  }).optional(),
  server_tool_event: z.object({ type: z.string(), call: z.unknown() }).nullish(),
  finish_reason: z.string().nullish(),
});
const chunkSchema = z.object({
  error: z.unknown().optional(),
  choices: z.array(choiceSchema).default([]),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }).nullish(),
});

function safeSource(source: z.infer<typeof sourceSchema>) {
  if (source.url.length > 2048) return undefined;
  const url = URL.parse(source.url);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined;
  return { url: url.href, title: source.title?.slice(0, 240) || url.hostname };
}

export function deepSeekTools(content: string, thinking: boolean, intent?: ModelStreamOptions['intent']) {
  const hasLink = /https?:\/\/[^\s]+/iu.test(content);
  if (intent === 'read' && hasLink) return [{ type: read }];
  if (intent === 'search' && (!thinking || !hasLink)) return [{ type: search }];
  return (thinking && hasLink ? [read] : thinking ? [search] : [search, read]).map((type) => ({ type }));
}

export async function openDeepSeekWebStream(options: ModelStreamOptions) {
  const { model, policy, messages, system, requestId, callerSignal, deadline, onEnd } = options;
  const cancel = new AbortController();
  const signal = AbortSignal.any([callerSignal, deadline, cancel.signal]);
  const configured = model.summary.thinking;
  const parameters = configured?.protocol === 'deepseek' ? thinkingParameters(configured, options.thinkingMode, options.thinkingEffort) : {};
  const thinking = parameters.thinking?.type === 'enabled' || (!parameters.thinking && model.webThinking === true);
  const provider = model.provider;
  const response = await policy.fetchFor(provider.baseUrl)(provider.baseUrl + '/chat/completions', {
    method: 'POST', signal,
    headers: { Authorization: `Bearer ${provider.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model.upstreamModel, stream: true, max_tokens: model.budget.outputReserve,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages],
      ...parameters,
      thinking: { type: thinking ? 'enabled' : 'disabled' },
      tools: deepSeekTools(messages.at(-1)?.content ?? '', thinking, options.intent),
      ...(provider.includeUsage === false ? {} : { stream_options: { include_usage: true } }),
    }),
  });
  if (!response.ok || !response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    void response.body?.cancel().catch(() => {});
    throw new Error('DeepSeek web tool request failed.');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({
    maxBufferSize: 2 * 1024 * 1024,
  })).getReader();
  const encoder = new TextEncoder();
  const calls = new Map<string, { id: string; action: string; status: string }>();
  const sources = new Map<string, { url: string; title: string; citations?: { start: number; end: number }[] }>();
  let usage: { inputTokens: number; outputTokens: number } | null = null;
  let finished = false;
  let answering = false;
  let reportedReasoning: string | undefined;
  let closed = false;

  function end(outcome: Parameters<typeof onEnd>[0]) {
    if (closed) return;
    closed = true;
    cancel.abort();
    void reader.cancel().catch(() => {});
    onEnd(outcome);
  }

  function mergeCall(raw: unknown) {
    const call = callSchema.safeParse(raw);
    if (!call.success) return;
    const { id, action, status, page, sources: results } = call.data;
    if (calls.has(id) || calls.size < 50) calls.set(id, { id, action: action.type, status: status ?? calls.get(id)?.status ?? 'running' });
    for (const item of [...(page ? [page] : []), ...(results ?? [])]) {
      const source = safeSource(item);
      if (source && sources.size < 50 && !sources.has(source.url)) sources.set(source.url, source);
    }
  }

  function mergeCitation(raw: unknown) {
    const annotation = annotationSchema.safeParse(raw);
    if (!annotation.success) return;
    const citation = annotation.data.url_citation;
    const source = safeSource(citation);
    if (!source || citation.end_index <= citation.start_index) return;
    const previous = sources.get(source.url)?.citations ?? [];
    sources.set(source.url, { ...source, citations: [...previous, { start: citation.start_index, end: citation.end_index }] });
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const send = (event: string, data: object) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      try {
        while (!closed) {
          signal.throwIfAborted();
          const { done, value } = await reader.read();
          if (closed) return;
          signal.throwIfAborted();
          if (done || value.data === '[DONE]') {
            if (!finished) throw new Error('DeepSeek stream closed prematurely.');
            send('done', { usage });
            controller.close();
            end({ status: 'done', usage });
            return;
          }
          const chunk = chunkSchema.parse(JSON.parse(value.data));
          if (chunk.error) throw new Error('DeepSeek stream failed.');
          if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
          const choice = chunk.choices[0];
          if (!choice) continue;
          const { delta, server_tool_event: event, finish_reason: reason } = choice;
          const reasoning = !answering && !delta?.content && publicReasoning(delta, provider.apiKey);
          if (reasoning && (reasoning.summary ?? '') !== reportedReasoning) {
            reportedReasoning = reasoning.summary ?? '';
            send('reasoning', reasoning);
          }
          if (delta?.content) {
            answering = true;
            send('delta', { text: delta.content });
          }
          if (event?.call) mergeCall(event.call);
          for (const step of delta?.server_tool_calls ?? []) for (const call of step.calls) mergeCall(call);
          for (const citation of (delta?.annotations ?? []).slice(0, 150)) mergeCitation(citation);
          if (event?.call || delta?.server_tool_calls || delta?.annotations) {
            send('web', { calls: [...calls.values()], sources: [...sources.values()].slice(0, 50) });
          }
          if (reason && reason !== 'stop' && reason !== 'length') throw new Error('DeepSeek response was incomplete.');
          if (reason) finished = true;
          if (reasoning || delta?.content || event?.call || delta?.server_tool_calls || delta?.annotations) return;
        }
      } catch (error) {
        if (closed) return;
        if (callerSignal.aborted) end({ status: 'cancelled' });
        else {
          const code = upstreamErrorCode(error, deadline);
          send('error', apiError(code, requestId));
          end({ status: 'error', code });
        }
        controller.close();
      }
    },
    cancel() { end({ status: 'cancelled' }); },
  });
}
