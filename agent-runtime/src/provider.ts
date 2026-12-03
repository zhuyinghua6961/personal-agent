import { publicReasoning } from './public-reasoning.js';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ConfiguredModel } from './config.js';
import { apiError, upstreamErrorCode } from './contracts.js';
import type { ChatMessage, Usage, UpstreamErrorCode } from './contracts.js';
import type { OutboundPolicy } from './outbound.js';
import { thinkingParameters, type ThinkingMode, type ThinkingEffort } from './thinking.js';
import { generateResponsesText, ResponsesError, streamResponses } from './openai-responses.js';
import { openDeepSeekWebStream } from './deepseek-web.js';

function chatCompletions(model: ConfiguredModel, policy: OutboundPolicy, streaming = false, parameters: object = {}) {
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

async function generateText(model: ConfiguredModel, policy: OutboundPolicy, system: string | undefined,
  content: string | { image: string; mediaType: string }, maxOutputTokens: number, abortSignal: AbortSignal, probe = false) {
  if (model.provider.protocol === 'openai-responses') {
    return generateResponsesText(model, policy, system, content, maxOutputTokens, abortSignal,
      responsesReasoning(model, undefined, undefined, false));
  }
  const part = typeof content === 'string' ? { type: 'text' as const, text: content } :
    { type: 'file' as const, data: { type: 'data' as const, data: content.image }, mediaType: content.mediaType };
  const result = await chatCompletions(model, policy).doGenerate({
    prompt: [...(system ? [{ role: 'system' as const, content: system }] : []), { role: 'user', content: [part] }],
    maxOutputTokens,
    abortSignal,
  });
  if (probe ? result.finishReason.unified === 'error' : result.finishReason.unified !== 'stop') {
    throw new Error('Provider generation did not complete.');
  }
  return result.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
}

export function generateSummary(model: ConfiguredModel, policy: OutboundPolicy, system: string,
  content: string, maxOutputTokens: number, abortSignal: AbortSignal) {
  return generateText(model, policy, system, content, maxOutputTokens, abortSignal);
}

export async function generateAuxiliary(model: ConfiguredModel, policy: OutboundPolicy, system: string,
  input: { question: string; hasAttachments: boolean } | { image: string; mediaType: string }, signal: AbortSignal) {
  const intent = 'question' in input;
  const text = await generateText(model, policy, system, intent ? JSON.stringify(input) : input,
    Math.min(intent ? 80 : 4096, model.budget.outputReserve), signal);
  return text.trim();
}

function responsesReasoning(model: ConfiguredModel, mode?: ThinkingMode, strength?: ThinkingEffort, summaries = true) {
  const config = model.summary.thinking;
  if (config?.protocol !== 'openai') return;
  const resolved = mode === 'default' || mode === undefined ? config.defaultMode : mode;
  const effort = resolved === 'disabled' ? 'none' : strength ?? config.defaultEffort ??
    (resolved === 'enabled' ? config.efforts?.[0] : undefined);
  const summary = summaries && config.summary && effort !== 'none' ? 'auto' as const : undefined;
  if (effort || summary) return { effort, summary };
}

function probeError(error: unknown, deadline: AbortSignal) {
  const code = upstreamErrorCode(error, deadline);
  if (code !== 'UPSTREAM_ERROR' || !(error instanceof ResponsesError)) return code;
  if (error.statusCode === 401 || error.statusCode === 403) return 'MODEL_CREDENTIAL_REJECTED';
  if (error.statusCode === 404) return 'MODEL_ENDPOINT_NOT_FOUND';
  if (error.statusCode === 429) return 'MODEL_UPSTREAM_RATE_LIMITED';
  if (error.incomplete) return 'MODEL_RESPONSE_INCOMPLETE';
  return code;
}

export function createModelProbe(policy: OutboundPolicy, timeoutMs: number) {
  return async (model: ConfiguredModel, callerSignal: AbortSignal) => {
    const started = Date.now();
    const deadline = AbortSignal.timeout(timeoutMs);
    const abortSignal = AbortSignal.any([callerSignal, deadline]);
    try {
      const maxOutputTokens = model.provider.protocol === 'openai-responses' ? model.budget.outputReserve : 8;
      await generateText(model, policy, undefined, 'Reply with OK.', maxOutputTokens, abortSignal, true);
      return { ok: true as const, latencyMs: Date.now() - started };
    } catch (error) {
      callerSignal.throwIfAborted();
      return {
        ok: false as const,
        latencyMs: Date.now() - started,
        errorCode: probeError(error, deadline),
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
  if (options.webEnabled && options.model.provider.protocol === 'openai-compatible') return openDeepSeekWebStream(options);
  const { model, policy, messages, system, requestId, callerSignal, deadline, onEnd } = options;
  const cancel = new AbortController();
  const abortSignal = AbortSignal.any([callerSignal, deadline, cancel.signal]);
  const { thinkingMode, thinkingEffort } = options;
  const stream = model.provider.protocol === 'openai-responses'
    ? await streamResponses(model, policy, messages, system, abortSignal, options.webEnabled === true,
      responsesReasoning(model, thinkingMode, thinkingEffort))
    : (await chatCompletions(model, policy, true, thinkingParameters(model.summary.thinking, thinkingMode, thinkingEffort)).doStream({
      includeRawChunks: true,
      prompt: [
        ...(system ? [{ role: 'system' as const, content: system }] : []),
        ...messages.map(({ role, content }) => ({ role, content: [{ type: 'text' as const, text: content }] })),
      ],
      maxOutputTokens: model.budget.outputReserve,
      abortSignal,
    })).stream;
  const reader = stream.getReader();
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

  function event(name: 'delta' | 'done' | 'error' | 'reasoning' | 'web', data: object) {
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
          if (!answering && (value.type === 'raw' || value.type === 'reasoning-summary')) {
            let delta: unknown;
            if (value.type === 'reasoning-summary') {
              delta = { reasoning_summary: value.summary };
            } else if (value.rawValue && typeof value.rawValue === 'object') {
              const choices: unknown = Reflect.get(value.rawValue, 'choices');
              if (Array.isArray(choices)) delta = choices[0]?.delta;
            }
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
          if (value.type === 'web') {
            controller.enqueue(event('web', value.activity));
            return;
          }
          if (value.type === 'finish' || value.type === 'responses-completed') {
            let usage = value.type === 'responses-completed' ? value.usage : null;
            if (value.type === 'finish') {
              if (value.finishReason.unified === 'error') throw new Error('Provider stream failed.');
              const inputTokens = value.usage.inputTokens.total;
              const outputTokens = value.usage.outputTokens.total;
              if (typeof inputTokens === 'number' && typeof outputTokens === 'number') usage = { inputTokens, outputTokens };
            }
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
