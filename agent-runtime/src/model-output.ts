import { z } from 'zod';
import { deepSeekOrigin } from './builtin-tools.js';
import type { ConfiguredModel } from './config.js';

export type OutputContract = { id: string; schema: z.ZodType };
export type ProviderOutputFormat = { type: 'json_object' } |
  { type: 'json_schema'; name: string; strict: true; schema: Record<string, unknown> };

function llmHostSchemaRoute({ summary, provider, upstreamModel }: ConfiguredModel) {
  return summary.id === 'llmHost/deepseek-v4.1-flash' && provider.protocol === 'openai-responses' &&
    upstreamModel === 'deepseek-v4.1-flash';
}

function schemaRoute(model: ConfiguredModel) {
  const { summary, provider, upstreamModel } = model;
  // Capability is specific to the probed catalog routes, not the wire protocol.
  return llmHostSchemaRoute(model) ||
    (summary.id === 'builtin-deepseek/deepseek-v4-flash' && provider.protocol === 'openai-compatible' &&
      new URL(provider.baseUrl).origin === deepSeekOrigin && upstreamModel === 'deepseek-v4-flash');
}

// Responses counts reasoning tokens against the output budget. Raise only the
// verified LLM Host route's final skill draft, leaving room for input even with
// a small configured context window. Never lower the normal output reserve.
export function skillDraftOutputReserve(model: ConfiguredModel): number {
  const { outputReserve, contextWindow, minimumInputTokens } = model.budget;
  return llmHostSchemaRoute(model)
    ? Math.max(outputReserve, Math.min(4096, Math.floor(contextWindow / 2), contextWindow - Math.max(1, minimumInputTokens)))
    : outputReserve;
}

// Send the structural subset used in the provider probes. Further constraints
// (lengths, ranges, refinements, etc.) remain in the authoritative local schema.
function isRecord(input: unknown): input is Record<string, unknown> {
  return input != null && typeof input === 'object' && !Array.isArray(input);
}

function providerSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const key of ['type', 'enum', 'required'] as const) {
    if (schema[key] !== undefined) output[key] = schema[key];
  }
  if ('const' in schema) output.enum = [schema.const];
  if (schema.additionalProperties === false) output.additionalProperties = false;
  if (isRecord(schema.properties)) {
    output.properties = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, isRecord(value) ? providerSchema(value) : {}]));
  }
  if (isRecord(schema.items)) output.items = providerSchema(schema.items);
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives)) output.anyOf = alternatives.filter(isRecord).map(providerSchema);
  return output;
}

export function providerOutputFormat(model: ConfiguredModel, contract?: OutputContract, jsonObject = false): ProviderOutputFormat | undefined {
  if (contract && schemaRoute(model)) {
    return { type: 'json_schema', name: contract.id, strict: true,
      schema: providerSchema(z.toJSONSchema(contract.schema, { io: 'input', unrepresentable: 'any', reused: 'inline' })) };
  }
  return jsonObject ? { type: 'json_object' } : undefined;
}

export type OutputFailure = 'empty' | 'json_syntax' | 'schema' | 'size_limit' | 'refusal' | 'finish_reason';

export class ModelOutputError extends Error {
  constructor(readonly code: 'MODEL_OUTPUT_INVALID' | 'MODEL_OUTPUT_INCOMPLETE' | 'MODEL_FORMAT_REJECTED',
    readonly reason?: OutputFailure) {
    super(code);
  }
}

export function validateModelOutput(contract: OutputContract, text: string): string {
  if (!text.trim()) throw new ModelOutputError('MODEL_OUTPUT_INVALID', 'empty');
  // Some providers wrap a structured action in Markdown. Accept a single
  // complete fence, then apply the same JSON and action-schema checks.
  const fenced = contract.id === 'agent_decision'
    ? /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}$/i.exec(text.trim()) : null;
  const json = fenced?.[1] ?? text;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new ModelOutputError('MODEL_OUTPUT_INVALID', 'json_syntax');
  }
  // Zod issues may contain model output. Return only a stable category.
  if (!contract.schema.safeParse(value).success) throw new ModelOutputError('MODEL_OUTPUT_INVALID', 'schema');
  return json;
}
