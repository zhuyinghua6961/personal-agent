import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import { modelIdSegment } from './contracts.js';
import { identifyReasoning, reasoningCapabilities, thinkingEffort, type ReasoningCapabilities } from './thinking.js';
import type { OutboundPolicy } from './outbound.js';
import { minimumInputFields, modelBudget, modelBudgetFields } from './model-budget.js';

const identifier = z.string().regex(modelIdSegment);
const name = z.string().trim().min(1);
export const providerModelSchema = z.strictObject({
  billingPrice: z.strictObject({
    currency: z.string().regex(/^[A-Z]{3}$/), usageFormat: z.enum(['uncached', 'cache-read', 'cache-read-write']),
    input: z.string(), output: z.string(), cacheRead: z.string(), cacheWrite: z.string(),
  }).optional(),
  id: identifier,
  upstreamModel: name,
  name,
  enabled: z.boolean(),
  webTools: z.boolean().optional(),
  webThinking: z.boolean().optional(),
  chatEnabled: z.boolean().optional(),
  vision: z.boolean().optional(),
  visionPriority: z.number().int().min(1).max(1000).optional(),
  ocrPriority: z.number().int().min(1).max(1000).optional(),
  intentPriority: z.number().int().min(1).max(1000).optional(),
  embedding: z.boolean().optional(),
  rerank: z.boolean().optional(),
  asr: z.boolean().optional(),
  thinking: z.unknown().optional(), // Published versions may still have the old model-level settings.
  reasoning: reasoningCapabilities.optional(),
  reasoningEfforts: z.array(thinkingEffort).min(1).max(thinkingEffort.options.length).optional(),
  ...modelBudgetFields,
});
export const responsesMinimumOutput = 16;
export const providerProtocol = z.enum(['openai-compatible', 'openai-responses']);
export const webToolsProtocol = z.enum(['deepseek', 'openai']);
const providerSchema = z.strictObject({
  id: identifier,
  name,
  protocol: providerProtocol,
  baseUrl: z.string().min(1),
  apiKey: z.string().optional(),
  includeUsage: z.boolean().optional(),
  webTools: webToolsProtocol.optional(),
  enabled: z.boolean().optional(),
  ...minimumInputFields,
  models: z.array(providerModelSchema),
});
const configSchema = z.strictObject({ providers: z.array(providerSchema) });

export type ProviderConfig = z.infer<typeof providerSchema>;
export interface ModelSummary {
  id: string;
  name: string;
  providerId: string;
  providerName: string;
  webTools?: boolean;
  webToolsProtocol?: 'openai';
  chatEnabled?: boolean;
  vision?: boolean;
  visionPriority?: number;
  ocrPriority?: number;
  intentPriority?: number;
  thinking?: Pick<ReasoningCapabilities, 'efforts' | 'modes'>;
}
export interface ConfiguredModel {
  summary: ModelSummary;
  provider: ProviderConfig;
  upstreamModel: string;
  budget: ReturnType<typeof modelBudget>;
  webThinking?: boolean;
  reasoning: ReasoningCapabilities;
}
export type ModelCatalog = ReadonlyMap<string, ConfiguredModel>;

export function compileModelCatalog(input: unknown, policy: OutboundPolicy): ModelCatalog {
  const config = configSchema.safeParse(input);
  if (!config.success) {
    const fields = config.error.issues.map(({ path }) => path.join('.') || 'providers');
    throw new Error(`Invalid model configuration at ${fields.join(', ')}.`);
  }

  const providerIds = new Set<string>();
  const catalog = new Map<string, ConfiguredModel>();
  for (const provider of config.data.providers) {
    if (providerIds.has(provider.id)) throw new Error(`Duplicate provider ID: ${provider.id}.`);
    providerIds.add(provider.id);
    if (provider.enabled === false) continue;
    try {
      provider.baseUrl = policy.validateBaseUrl(provider.baseUrl).href.replace(/\/+$/, '');
    } catch {
      throw new Error(`Invalid baseUrl for provider ${provider.id}.`);
    }
    if (provider.models.some((model) => model.enabled) &&
        (!provider.apiKey?.trim() || !/^[!-~]+$/.test(provider.apiKey))) {
      throw new Error(`Missing or invalid API key for provider ${provider.id}.`);
    }

    const modelIds = new Set<string>();
    for (const model of provider.models) {
      const id = `${provider.id}/${model.id}`;
      if (modelIds.has(model.id)) throw new Error(`Duplicate model ID: ${id}.`);
      modelIds.add(model.id);
      if (model.enabled) {
        const responses = provider.protocol === 'openai-responses';
        const webTools = model.webTools === true && provider.webTools === (responses ? 'openai' : 'deepseek');
        const reasoning = identifyReasoning(provider, model.upstreamModel, model.reasoning, model.reasoningEfforts);
        const { efforts, modes } = reasoning;
        const budget = modelBudget(model, provider);
        const { contextWindow, outputReserve, tokenizer } = budget;
        const summary = { contextWindow, outputReserve, tokenizer, id, name: model.name, providerId: provider.id, providerName: provider.name, ...(webTools ? { webTools, ...(responses ? { webToolsProtocol: 'openai' as const } : {}) } : {}),
          ...(model.chatEnabled === false ? { chatEnabled: false } : {}),
          ...(model.vision ? { vision: true } : {}),
          ...(model.visionPriority ? { visionPriority: model.visionPriority } : {}),
          ...(model.ocrPriority ? { ocrPriority: model.ocrPriority } : {}),
          ...(model.intentPriority ? { intentPriority: model.intentPriority } : {}),
          ...(efforts.length || modes?.length ? { thinking: { efforts, modes } } : {}) };
        if (responses && budget.outputReserve < responsesMinimumOutput) {
          throw new Error('Responses models require at least 16 output tokens.');
        }
        catalog.set(id, { summary, provider, upstreamModel: model.upstreamModel, budget, reasoning, webThinking: model.webThinking });
      }
    }
  }
  return catalog;
}

export async function loadYamlCatalog(
  path: string,
  policy: OutboundPolicy,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelCatalog> {
  const source = await readFile(path, 'utf8');
  let input: unknown;
  try {
    input = parse(source, { maxAliasCount: 0, prettyErrors: false });
  } catch {
    throw new Error('Invalid provider YAML.');
  }

  const parsed = configSchema.safeParse(input);
  if (!parsed.success) return compileModelCatalog(input, policy);
  for (const provider of parsed.data.providers) {
    const reference = provider.apiKey?.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
    if (reference) provider.apiKey = env[reference[1]];
    else if (provider.apiKey?.startsWith('${')) {
      throw new Error(`Invalid API key reference for provider ${provider.id}.`);
    }
  }
  return compileModelCatalog(parsed.data, policy);
}
