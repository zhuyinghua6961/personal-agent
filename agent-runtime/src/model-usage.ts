import { createHash, randomUUID } from 'node:crypto';
import type { ConfiguredModel } from './config.js';
import type { Usage } from './contracts.js';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function tokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000 ? value : undefined;
}

export function providerUsage(raw: unknown): Usage | null {
  const usage = record(raw);
  const details = record(usage.input_tokens_details ?? usage.prompt_tokens_details);
  const miss = tokens(usage.prompt_cache_miss_tokens);
  const hit = tokens(usage.prompt_cache_hit_tokens) ?? tokens(details.cached_tokens) ?? tokens(usage.cache_read_input_tokens);
  const input = tokens(usage.input_tokens ?? usage.prompt_tokens) ?? (hit != null && miss != null ? tokens(hit + miss) : undefined);
  const output = tokens(usage.output_tokens ?? usage.completion_tokens);
  const write = tokens(usage.prompt_cache_write_tokens ?? usage.prompt_cache_creation_tokens ??
    details.cache_write_tokens ?? details.cache_creation_input_tokens ?? usage.cache_creation_input_tokens);
  if (input == null && output == null && write == null) return null;
  const validHit = input != null && hit != null && hit <= input ? hit : undefined;
  return {
    inputTokens: input, outputTokens: output, cacheHitTokens: validHit,
    cacheMissTokens: validHit != null ? input! - validHit : (input != null && miss != null && miss <= input ? miss : undefined),
    cacheWriteTokens: write,
  };
}

// Stream usage is cumulative. Some gateways send details in a separate frame.
export function mergeUsage(previous: Usage | null, next: Usage | null): Usage | null {
  if (!next) return previous;
  if (!previous || (next.inputTokens != null && previous.inputTokens !== next.inputTokens)) return next;
  return {
    inputTokens: next.inputTokens ?? previous.inputTokens,
    outputTokens: next.outputTokens ?? previous.outputTokens,
    cacheHitTokens: next.cacheHitTokens ?? previous.cacheHitTokens,
    cacheMissTokens: next.cacheMissTokens ?? previous.cacheMissTokens,
    cacheWriteTokens: next.cacheWriteTokens ?? previous.cacheWriteTokens,
  };
}

export type ModelPurpose = 'answer' | 'intent' | 'summary' | 'vision' | 'ocr' | 'title';
type CallStatus = 'completed' | 'failed' | 'cancelled' | 'timeout';
export type ModelCall = {
  id: string; requestId: string; turnId?: string; provider: string; model: string; modelId: string;
  purpose: ModelPurpose; status: CallStatus; startedAt: string; durationMs: number; firstTokenMs?: number;
  usage: Usage | null;
};

export class ModelMeasurement {
  private readonly startedAt = new Date();
  private readonly started = performance.now();
  private readonly id = randomUUID();
  private firstTokenMs?: number;
  private finished = false;
  usage: Usage | null = null;

  constructor(private readonly model: ConfiguredModel, private readonly purpose: ModelPurpose,
    private readonly requestId: string, private readonly turnId: string | undefined,
    private readonly report?: (call: ModelCall) => Promise<void>) {}

  firstToken() {
    this.firstTokenMs ??= Math.round(performance.now() - this.started);
  }

  async finish(status: CallStatus) {
    if (this.finished) return;
    this.finished = true;
    const { provider, upstreamModel, summary } = this.model;
    await this.report?.({
      id: this.id, requestId: this.requestId, turnId: this.turnId, provider: provider.id, model: upstreamModel,
      modelId: summary.id, purpose: this.purpose, status, startedAt: this.startedAt.toISOString(),
      durationMs: Math.round(performance.now() - this.started), firstTokenMs: this.firstTokenMs, usage: this.usage,
    });
  }
}

export function openAICacheParameters(model: ConfiguredModel, conversationId?: string) {
  if (!conversationId || new URL(model.provider.baseUrl).origin !== 'https://api.openai.com') return {};
  const key = createHash('sha256').update(conversationId + '/' + model.summary.id).digest('hex');
  return { prompt_cache_key: key };
}
