import { EventSourceParserStream } from 'eventsource-parser/stream';
import { z } from 'zod';
import { desktopCall } from './contracts.js';
import type { ConfiguredModel } from './config.js';
import type { ChatMessage, DesktopTools, StreamImage, Usage } from './contracts.js';
import { completeUsage, mergeUsage, providerUsage, type ModelMeasurement } from './model-usage.js';
import { safeSource } from './public-web.js';
import type { OutboundPolicy } from './outbound.js';

type Image = { image: string; mediaType: string; question?: string };
type MultimodalText = { text: string; images: StreamImage[] };
type ResponsesInput = ChatMessage | { role: 'user'; content: string | Image | MultimodalText };
type Reasoning = { effort?: string; summary?: 'auto' };

const responseSchema = z.object({
  status: z.string().nullish(),
  error: z.unknown().optional(),
  incomplete_details: z.unknown().optional(),
  usage: z.unknown().optional(),
  output: z.array(z.unknown()).optional(),
});
const outputMessage = z.object({ type: z.literal('message'), role: z.literal('assistant'), content: z.array(z.unknown()) });
const outputText = z.discriminatedUnion('type', [
  z.object({ type: z.literal('output_text'), text: z.string() }),
  z.object({ type: z.literal('refusal'), refusal: z.string() }),
]);
const searchCall = z.object({
  type: z.literal('web_search_call'),
  id: z.string().min(1).max(200),
  status: z.enum(['in_progress', 'searching', 'completed', 'failed', 'incomplete']),
  action: z.object({ type: z.enum(['search', 'open_page', 'find_in_page']) }),
});
const urlCitation = z.object({
  type: z.literal('url_citation'), url: z.string(), title: z.string().optional(),
  start_index: z.number().int().nonnegative(), end_index: z.number().int().positive(),
});
const annotatedText = z.object({ type: z.literal('output_text'), annotations: z.array(z.unknown()) });
const streamEvent = z.object({ type: z.string(), delta: z.string().optional(), text: z.string().optional(), response: z.unknown().optional() });

export class ResponsesError extends Error {
  constructor(readonly statusCode?: number, readonly responseBody?: string, readonly incomplete = false) {
    super(incomplete ? 'Provider response was incomplete.' : 'Provider response failed.');
  }
}

function completedResponse(value: unknown) {
  const response = responseSchema.parse(value);
  if (response.status === 'incomplete' || response.incomplete_details) throw new ResponsesError(undefined, undefined, true);
  if ((response.status != null && response.status !== 'completed') || response.error) throw new ResponsesError();
  return response;
}

function responseText(response: z.infer<typeof responseSchema>) {
  return (response.output ?? []).flatMap((item) => {
    const message = outputMessage.safeParse(item);
    if (!message.success) return [];
    return message.data.content.flatMap((part) => {
      const text = outputText.safeParse(part);
      if (!text.success) return [];
      return text.data.type === 'output_text' ? text.data.text : text.data.refusal;
    });
  }).join('');
}

async function request(model: ConfiguredModel, policy: OutboundPolicy, input: ResponsesInput[], instructions: string | undefined,
  maxOutputTokens: number, signal: AbortSignal, stream: boolean, reasoning?: Reasoning, webEnabled = false, cache = {}, desktop?: DesktopTools) {
  const { baseUrl, apiKey } = model.provider;
  const response = await policy.fetchFor(baseUrl)(baseUrl + '/responses', {
    method: 'POST',
    signal,
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify({
      model: model.upstreamModel,
      instructions,
      input: [...input.map(({ role, content }) => ({
        role,
        content: typeof content === 'string'
          ? content
          : 'images' in content
            ? [
                { type: 'input_text', text: content.text },
                ...content.images.flatMap((img) => [
                  ...(img.label ? [{ type: 'input_text', text: `[Image: ${img.label}]` }] : []),
                  { type: 'input_image', image_url: `data:${img.mediaType};base64,${img.image}`, detail: 'auto' },
                ]),
              ]
            : [
                ...(content.question ? [{ type: 'input_text', text: content.question }] : []),
                { type: 'input_image', image_url: `data:${content.mediaType};base64,${content.image}`, detail: 'auto' },
              ],
      })), ...(desktop?.rounds.flatMap(({ text, calls, results }) => [
        ...(text ? [{ role: 'assistant', content: text }] : []),
        ...calls.map(({ id, name, arguments: args }) => ({ type: 'function_call', call_id: id, name, arguments: args })),
        ...calls.map(({ id }, index) => ({ type: 'function_call_output', call_id: id, output: results[index] })),
      ]) ?? [])],
      stream,
      store: false,
      max_output_tokens: maxOutputTokens,
      reasoning,
      ...cache,
      ...(webEnabled ? { tools: [{ type: 'web_search' }] } : {}),
      ...(desktop?.definitions.length ? { tools: desktop.definitions.map(({ name, description, schema }) => ({
        type: 'function', name, description, parameters: schema, strict: false,
      })) } : {}),
    }),
  });
  if (response.ok) return response;
  if (response.status === 400 && model.budget.minimumInputTokens > 0 && response.body) {
    // Only inspect the bounded error prefix for the existing minimum-token classifier.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let detail = '';
    try {
      while (bytes < 8192) {
        const { done, value } = await reader.read();
        if (done) break;
        detail += decoder.decode(value.subarray(0, 8192 - bytes), { stream: true });
        bytes += value.byteLength;
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    throw new ResponsesError(400, detail + decoder.decode());
  }
  void response.body?.cancel().catch(() => {});
  throw new ResponsesError(response.status);
}

export async function generateResponsesText(model: ConfiguredModel, policy: OutboundPolicy, system: string | undefined,
  content: string | Image, maxOutputTokens: number, signal: AbortSignal, reasoning?: Reasoning, measurement?: ModelMeasurement) {
  const response = await request(model, policy, [{ role: 'user', content }], system, maxOutputTokens, signal, false, reasoning);
  const data = await response.json();
  if (measurement) measurement.usage = providerUsage(responseSchema.parse(data).usage);
  const text = responseText(completedResponse(data));
  if (!text.trim()) throw new ResponsesError();
  return text;
}

function webActivity(output: unknown[]) {
  const calls = [];
  const sources = new Map<string, { url: string; title: string; citations: { start: number; end: number }[] }>();
  for (const item of output) {
    const call = searchCall.safeParse(item);
    if (call.success && calls.length < 50) {
      const { id, status, action } = call.data;
      calls.push({ id, action: action.type, status: status === 'completed' ? 'completed' : 'failed' });
    }
    const message = outputMessage.safeParse(item);
    if (!message.success) continue;
    for (const part of message.data.content) {
      const text = annotatedText.safeParse(part);
      if (!text.success) continue;
      for (const raw of text.data.annotations.slice(0, 150)) {
        const citation = urlCitation.safeParse(raw);
        if (!citation.success) continue;
        const { start_index: start, end_index: end } = citation.data;
        const source = safeSource(citation.data);
        if (!source || end <= start) continue;
        const previous = sources.get(source.url);
        if (previous && previous.citations.length < 150) previous.citations.push({ start, end });
        else if (sources.size < 50 && !previous) sources.set(source.url, { ...source, citations: [{ start, end }] });
      }
    }
  }
  return { calls, sources: [...sources.values()] };
}

export type ResponsesStreamPart =
  | { type: 'text-delta'; delta: string }
  | { type: 'reasoning-summary'; summary: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: string }
  | { type: 'web'; activity: ReturnType<typeof webActivity> }
  | { type: 'responses-completed'; usage: Usage | null; billingUsage?: Usage | null };

export async function streamResponses(model: ConfiguredModel, policy: OutboundPolicy, messages: ChatMessage[],
  system: string | undefined, signal: AbortSignal, webEnabled: boolean, reasoning?: Reasoning, cache = {}, measurement?: ModelMeasurement,
  images?: StreamImage[], desktop?: DesktopTools) {
  const input: ResponsesInput[] = images?.length
    ? messages.map((message, index) => (index === messages.length - 1 && message.role === 'user'
      ? { role: 'user' as const, content: { text: message.content, images } }
      : message))
    : messages;
  const response = await request(model, policy, input, system, model.budget.outputReserve, signal, true, reasoning, webEnabled, cache, desktop);
  if (!response.body || response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream') {
    void response.body?.cancel().catch(() => {});
    throw new ResponsesError();
  }

  let sentText = false;
  let usage: Usage | null = null;
  return response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({
    maxBufferSize: 2 * 1024 * 1024,
  })).pipeThrough(new TransformStream<{ data: string }, ResponsesStreamPart>({
    transform({ data }, controller) {
      if (data === '[DONE]') throw new ResponsesError();
      const event = streamEvent.parse(JSON.parse(data));
      if (event.response) {
        usage = mergeUsage(usage, providerUsage(responseSchema.parse(event.response).usage, true));
        if (measurement) measurement.usage = usage;
      }
      switch (event.type) {
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          if (event.delta) {
            sentText = true;
            controller.enqueue({ type: 'text-delta', delta: event.delta });
          }
          break;
        case 'response.reasoning_summary_text.done':
          if (event.text) controller.enqueue({ type: 'reasoning-summary', summary: event.text });
          break;
        case 'response.failed':
        case 'response.cancelled':
        case 'error':
          throw new ResponsesError();
        case 'response.incomplete':
          throw new ResponsesError(undefined, undefined, true);
        case 'response.completed': {
          const result = completedResponse(event.response);
          const billingUsage = providerUsage(result.usage);
          if (measurement) measurement.finalBillingUsage = billingUsage;
          const calls = desktop ? (result.output ?? []).flatMap((item) => {
            if (!item || typeof item !== 'object' || Reflect.get(item, 'type') !== 'function_call') return [];
            return [desktopCall.parse({
              id: Reflect.get(item, 'call_id'), name: Reflect.get(item, 'name'), arguments: Reflect.get(item, 'arguments'),
            })];
          }) : [];
          for (const { id, name, arguments: args } of calls) {
            controller.enqueue({ type: 'tool-call', toolCallId: id, toolName: name, input: args });
          }
          if (!sentText) {
            const text = responseText(result);
            if (!text.trim() && !calls.length) throw new ResponsesError();
            if (text) controller.enqueue({ type: 'text-delta', delta: text });
          }
          if (webEnabled) {
            const activity = webActivity(result.output ?? []);
            if (activity.calls.length || activity.sources.length) controller.enqueue({ type: 'web', activity });
          }
          controller.enqueue({ type: 'responses-completed', usage: completeUsage(usage), billingUsage });
          controller.terminate();
          break;
        }
      }
    },
  }));
}
