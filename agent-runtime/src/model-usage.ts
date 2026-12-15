import { createHash, randomUUID } from 'node:crypto';
import type { ConfiguredModel } from './config.js';
import type { Usage } from './contracts.js';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function tokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000 ? value : undefined;
}

function cacheHitFields(usage: Record<string, unknown>) {
  return [
    usage.prompt_cache_hit_tokens,
    record(usage.input_tokens_details).cached_tokens,
    record(usage.prompt_tokens_details).cached_tokens,
    usage.cache_read_input_tokens,
    usage.cached_tokens,
  ];
}

export function reportsCacheHit(raw: unknown) {
  return cacheHitFields(record(raw)).some(value => value !== undefined);
}

export function providerUsage(raw: unknown, partial = false): Usage | null {
  const usage = record(raw);
  const details = record(usage.input_tokens_details ?? usage.prompt_tokens_details);
  const miss = tokens(usage.prompt_cache_miss_tokens);
  const hit = cacheHitFields(usage).map(tokens).find(value => value !== undefined);
  const input = tokens(usage.input_tokens ?? usage.prompt_tokens) ?? (hit != null && miss != null ? tokens(hit + miss) : undefined);
  const output = tokens(usage.output_tokens ?? usage.completion_tokens);
  const write = tokens(usage.prompt_cache_write_tokens ?? usage.prompt_cache_creation_tokens ??
    details.cache_write_tokens ?? details.cache_creation_input_tokens ?? usage.cache_creation_input_tokens);
  const normalized = { inputTokens: input, outputTokens: output, cacheHitTokens: hit, cacheMissTokens: miss, cacheWriteTokens: write };
  return partial && input == null && (hit != null || miss != null) ? normalized : completeUsage(normalized);
}

// Stream usage is cumulative. Some gateways send details in a separate frame.
export function mergeUsage(previous: Usage | null, next: Usage | null): Usage | null {
  if (!next) return previous;
  if (!previous || (previous.inputTokens != null && next.inputTokens != null && previous.inputTokens !== next.inputTokens)) return next;
  const merged = {
    inputTokens: next.inputTokens ?? previous.inputTokens,
    outputTokens: next.outputTokens ?? previous.outputTokens,
    cacheHitTokens: next.cacheHitTokens ?? previous.cacheHitTokens,
    cacheMissTokens: next.cacheMissTokens ?? previous.cacheMissTokens,
    cacheWriteTokens: next.cacheWriteTokens ?? previous.cacheWriteTokens,
  };
  return merged.inputTokens == null ? merged : completeUsage(merged);
}

export function completeUsage(usage: Usage | null): Usage | null {
  if (!usage) return null;
  const { inputTokens: input, outputTokens, cacheWriteTokens } = usage;
  if (input == null && outputTokens == null && cacheWriteTokens == null) return null;
  const valid = (amount: number | undefined) => input != null && amount != null && amount <= input ? amount : undefined;
  const hit = valid(usage.cacheHitTokens);
  return { inputTokens: input, outputTokens, cacheHitTokens: hit,
    cacheMissTokens: input != null && hit != null ? input - hit : valid(usage.cacheMissTokens), cacheWriteTokens };
}

export type ModelPurpose = 'answer' | 'intent' | 'summary' | 'vision' | 'ocr' | 'title' | 'skill_analysis' | 'follow_up';
export type CallStatus = 'completed' | 'failed' | 'cancelled' | 'timeout';
export type ModelCall = {
  id: string; requestId: string; turnId?: string; imJobId?: string; provider: string; model: string; modelId: string;
  purpose: ModelPurpose; status: CallStatus; startedAt: string; durationMs: number; firstTokenMs?: number;
  usage: Usage | null;
};

export function modelCallReporter(report: ((call: ModelCall) => Promise<void>) | undefined) {
  if (!report) return undefined;
  const deliver = report;
  const waiting: ModelCall[] = [];
  let active = 0;

  function dispatch(call: ModelCall) {
    active++;
    void Promise.resolve().then(() => deliver(call)).catch(() => {
      console.error(JSON.stringify({ event: 'model_call_delivery_failed', id: call.id, requestId: call.requestId }));
    }).finally(() => {
      active--;
      const next = waiting.shift();
      if (next) dispatch(next);
    });
  }

  return (call: ModelCall) => {
    if (active < 4) dispatch(call);
    else if (waiting.length < 256) waiting.push(call);
    else console.error(JSON.stringify({ event: 'model_call_queue_full', id: call.id, requestId: call.requestId }));
  };
}

export class ModelMeasurement {
  private readonly startedAt = new Date();
  private readonly started = performance.now();
  private firstTokenMs?: number;
  private finished = false;
  usage: Usage | null = null;
  finalBillingUsage: Usage | null = null;

  constructor(private readonly route: Pick<ModelCall, 'provider' | 'model' | 'modelId'>, private readonly purpose: ModelPurpose,
    private readonly requestId: string, private readonly turnId: string | undefined,
    private readonly report?: (call: ModelCall) => void, private readonly imJobId?: string, private readonly id: string = randomUUID()) {}

  firstToken() {
    this.firstTokenMs ??= Math.round(performance.now() - this.started);
  }

  finish(status: CallStatus) {
    if (this.finished) return;
    this.finished = true;
    this.report?.({
      id: this.id, requestId: this.requestId, turnId: this.turnId, imJobId: this.imJobId, ...this.route,
      purpose: this.purpose, status, startedAt: this.startedAt.toISOString(),
      durationMs: Math.round(performance.now() - this.started), firstTokenMs: this.firstTokenMs, usage: completeUsage(this.usage),
    });
  }
}

export function openAICacheParameters(model: ConfiguredModel, conversationId?: string) {
  if (!conversationId || new URL(model.provider.baseUrl).origin !== 'https://api.openai.com') return {};
  const key = createHash('sha256').update(conversationId + '/' + model.summary.id).digest('hex');
  return { prompt_cache_key: key };
}
