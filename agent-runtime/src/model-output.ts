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
      schema: providerSchema(z.toJSONSchema(contract.schema, { io: 'input', unrepresentable: 'any' })) };
  }
  return jsonObject ? { type: 'json_object' } : undefined;
}

export class ModelOutputError extends Error {
  constructor(readonly code: 'MODEL_OUTPUT_INVALID' | 'MODEL_OUTPUT_INCOMPLETE' | 'MODEL_FORMAT_REJECTED') {
    super(code);
  }
}

export function validateModelOutput(contract: OutputContract, text: string): void {
  try {
    contract.schema.parse(JSON.parse(text));
  } catch {
    // Validation details may contain model output. Keep error reporting generic.
    throw new ModelOutputError('MODEL_OUTPUT_INVALID');
  }
}
