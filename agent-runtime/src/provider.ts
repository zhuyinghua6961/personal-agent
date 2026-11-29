import { publicReasoning } from './public-reasoning.js';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ConfiguredModel } from './config.js';
import { apiError, upstreamErrorCode } from './contracts.js';
import type { ChatMessage, Usage, UpstreamErrorCode } from './contracts.js';
import type { OutboundPolicy } from './outbound.js';
import { thinkingParameters, type ThinkingMode, type ThinkingEffort } from './thinking.js';
import { openDeepSeekWebStream } from './deepseek-web.js';

function adapter(model: ConfiguredModel, policy: OutboundPolicy, streaming = false, parameters: object = {}) {
  const { provider } = model;
  const providerFetch = policy.fetchFor(provider.baseUrl);
  return createOpenAICompatible({
    name: provider.id,
    baseURL: provider.baseUrl,
    apiKey: provider.apiKey,
    includeUsage: provider.includeUsage ?? true,
    transformRequestBody: (body) => ({ ...body, ...parameters }),
    fetch: async (input, init) => {
      const response = await providerFetch(input, init);
      if (streaming && response.ok &&
          response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream') {
        void response.body?.cancel().catch(() => {});
        throw new Error('Provider returned an invalid streaming response.');
      }
      return response;
    },
  }).chatModel(model.upstreamModel);
}

export async function generateSummary(model: ConfiguredModel, policy: OutboundPolicy, system: string,
  content: string, maxOutputTokens: number, abortSignal: AbortSignal) {
  const result = await adapter(model, policy).doGenerate({
    prompt: [{ role: 'system', content: system }, { role: 'user', content: [{ type: 'text', text: content }] }],
    maxOutputTokens,
    abortSignal,
  });
  if (result.finishReason.unified !== 'stop') throw new Error('Summary generation did not complete.');
  return result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
}

export async function generateAuxiliary(model: ConfiguredModel, policy: OutboundPolicy, system: string,
  input: { question: string; hasAttachments: boolean } | { image: string; mediaType: string }, signal: AbortSignal) {
  const part = 'question' in input
    ? { type: 'text' as const, text: JSON.stringify(input) }
    : { type: 'file' as const, data: { type: 'data' as const, data: input.image }, mediaType: input.mediaType };
  const result = await adapter(model, policy).doGenerate({
    prompt: [{ role: 'system', content: system }, { role: 'user', content: [part] }],
    maxOutputTokens: Math.min('question' in input ? 80 : 4096, model.budget.outputReserve),
    abortSignal: signal,
  });
  if (result.finishReason.unified !== 'stop') throw new Error('Auxiliary generation did not complete.');
  return result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('').trim();
}

export function createModelProbe(policy: OutboundPolicy, timeoutMs: number) {
  return async (model: ConfiguredModel, callerSignal: AbortSignal) => {
    const started = Date.now();
    const deadline = AbortSignal.timeout(timeoutMs);
    const abortSignal = AbortSignal.any([callerSignal, deadline]);
    try {
      const result = await adapter(model, policy).doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK.' }] }],
        maxOutputTokens: 8,
        abortSignal,
      });
      if (result.finishReason.unified === 'error') throw new Error('Provider probe failed.');
      return { ok: true as const, latencyMs: Date.now() - started };
    } catch (error) {
      callerSignal.throwIfAborted();
      return {
        ok: false as const,
        latencyMs: Date.now() - started,
        errorCode: upstreamErrorCode(error, deadline),
      };
    }
  };
}

type StreamOutcome =
  | { status: 'done'; usage: Usage | null }
  | { status: 'error'; code: UpstreamErrorCode }
  | { status: 'cancelled' };

export interface ModelStreamOptions {
  model: ConfiguredModel;
  policy: OutboundPolicy;
  messages: ChatMessage[];
  system?: string;
  webEnabled?: boolean;
  thinkingMode?: ThinkingMode;
  thinkingEffort?: ThinkingEffort;
  intent?: 'chat' | 'attachment' | 'search' | 'read';
  requestId: string;
  callerSignal: AbortSignal;
  deadline: AbortSignal;
  onEnd: (outcome: StreamOutcome) => void;
}

export async function openModelStream(options: ModelStreamOptions) {
  if (options.webEnabled) return openDeepSeekWebStream(options);
  const { model, policy, messages, system, requestId, callerSignal, deadline, onEnd } = options;
  const cancel = new AbortController();
  const abortSignal = AbortSignal.any([callerSignal, deadline, cancel.signal]);
  const upstream = await adapter(model, policy, true, thinkingParameters(model.summary.thinking, options.thinkingMode, options.thinkingEffort)).doStream({
    includeRawChunks: true,
    prompt: [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      ...messages.map(({ role, content }) => ({ role, content: [{ type: 'text' as const, text: content }] })),
    ],
    maxOutputTokens: model.budget.outputReserve,
    abortSignal,
  });
  const reader = upstream.stream.getReader();
  const encoder = new TextEncoder();
  let ended = false;
  let answering = false;
  let reportedReasoning: string | undefined;

  function end(outcome: StreamOutcome) {
    if (ended) return;
    ended = true;
    cancel.abort();
    void reader.cancel().catch(() => {});
    onEnd(outcome);
  }

  function event(name: 'delta' | 'done' | 'error' | 'reasoning', data: object) {
    return encoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!ended) {
          abortSignal.throwIfAborted();
          const { done, value } = await reader.read();
          if (ended) return;
          abortSignal.throwIfAborted();
          if (done) throw new Error('Provider stream closed prematurely.');
          if (value.type === 'error') throw value.error;
          if (value.type === 'raw' && !answering && value.rawValue && typeof value.rawValue === 'object') {
            const choices: unknown = Reflect.get(value.rawValue, 'choices');
            const delta = Array.isArray(choices) ? choices[0]?.delta : undefined;
            const update = publicReasoning(delta, model.provider.apiKey);
            if (update && (update.summary ?? '') !== reportedReasoning) {
              reportedReasoning = update.summary ?? '';
              controller.enqueue(event('reasoning', update));
              return;
            }
          }
          if (value.type === 'text-delta' && value.delta.length > 0) {
            answering = true;
            controller.enqueue(event('delta', { text: value.delta }));
            return;
          }
          if (value.type === 'finish') {
            if (value.finishReason.unified === 'error') throw new Error('Provider stream failed.');
            const inputTokens = value.usage.inputTokens.total;
            const outputTokens = value.usage.outputTokens.total;
            const usage = typeof inputTokens === 'number' && typeof outputTokens === 'number'
              ? { inputTokens, outputTokens }
              : null;
            controller.enqueue(event('done', { usage }));
            controller.close();
            end({ status: 'done', usage });
            return;
          }
        }
      } catch (error) {
        if (ended) return;
        if (callerSignal.aborted) {
          controller.close();
          end({ status: 'cancelled' });
          return;
        }
        const code = upstreamErrorCode(error, deadline, model.budget.minimumInputTokens);
        controller.enqueue(event('error', apiError(code, requestId)));
        controller.close();
        end({ status: 'error', code });
      }
    },
    cancel() {
      end({ status: 'cancelled' });
    },
  });
}
