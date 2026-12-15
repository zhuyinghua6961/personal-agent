import { z } from 'zod';
import type { ConfiguredModel, ProviderConfig } from './config.js';

export const thinkingMode = z.enum(['default', 'enabled', 'disabled']);
export const thinkingEffort = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const explicitModes = thinkingMode.exclude(['default']);
export const reasoningCapabilities = z.strictObject({
  efforts: z.array(thinkingEffort).max(thinkingEffort.options.length),
  modes: z.array(explicitModes).max(2).optional(),
  summary: z.boolean().optional(),
});
export type ReasoningCapabilities = z.infer<typeof reasoningCapabilities>;
export type ThinkingMode = z.infer<typeof thinkingMode>;
export type ThinkingEffort = z.infer<typeof thinkingEffort>;

type Provider = Pick<ProviderConfig, 'protocol' | 'baseUrl' | 'webTools'>;
type Dialect = 'responses' | 'chat-completions' | 'deepseek' | 'qwen';

function dialect(provider: Provider): Dialect {
  if (provider.protocol === 'openai-responses') return 'responses';
  const host = new URL(provider.baseUrl).hostname;
  if (provider.webTools === 'deepseek' || host === 'api.deepseek.com') return 'deepseek';
  if (/^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(host)) return 'qwen';
  return 'chat-completions';
}

const modes = explicitModes.options;
const standard = ['low', 'medium', 'high'] as const;

export function usesLucooFlash(provider: Provider, model: string) {
  return provider.protocol === 'openai-compatible' && new URL(provider.baseUrl).origin === 'https://api.lucoo.net' &&
    model === 'deepseek-v4.1-flash';
}

export function webEvidenceThinkingEffort(model: ConfiguredModel): ThinkingEffort | undefined {
  // Paired replays on this route showed materially steadier cache usage with an explicit low effort.
  if (dialect(model.provider) === 'chat-completions' && usesLucooFlash(model.provider, model.upstreamModel) &&
    model.reasoning.efforts.includes('low')) return 'low';
}

function modelRule(provider: Provider, id: string): ReasoningCapabilities {
  const format = dialect(provider);
  if (format === 'deepseek') {
    // Older DeepSeek V4 deployments expose high/max. The newer flash alias also exposes low.
    if (id === 'deepseek-flash') return { efforts: ['low', 'high', 'max'], modes };
    if (['deepseek-v4-flash', 'deepseek-v4-pro'].includes(id)) return { efforts: ['high', 'max'], modes };
    if (['deepseek-chat', 'deepseek-reasoner'].includes(id)) return { efforts: [], modes };
  } else if (format === 'qwen') {
    // The verified DashScope compatible request uses enable_thinking.
    if (id === 'qwen-plus') return { efforts: [], modes };
  } else if (format === 'chat-completions' && usesLucooFlash(provider, id)) {
    return { efforts: ['low', 'high', 'max'] };
  } else if (new URL(provider.baseUrl).hostname === 'api.openai.com') {
    if (/^gpt-5(?:-mini|-nano)?(?:-2025-08-07)?$/.test(id)) return { efforts: ['minimal', ...standard] };
    if (/^gpt-5\.1(?:-2025-11-13)?$/.test(id)) return { efforts: ['none', ...standard] };
    if (/^gpt-5\.2(?:-2025-12-11)?$/.test(id)) return { efforts: ['none', ...standard, 'xhigh'] };
    if (/^(?:o3(?:-2025-04-16)?|o4-mini(?:-2025-04-16)?)$/.test(id)) return { efforts: [...standard] };
  }
  return { efforts: [] };
}

export function identifyReasoning(provider: Provider, upstreamModel: string, metadata?: ReasoningCapabilities,
  reasoningEfforts?: ThinkingEffort[]): ReasoningCapabilities {
  const capabilities = metadata ?? modelRule(provider, upstreamModel);
  const format = dialect(provider);
  const efforts = [...new Set(reasoningEfforts ?? capabilities.efforts)].filter((effort) =>
    format === 'deepseek' ? ['none', 'low', 'high', 'max'].includes(effort) : format !== 'qwen');
  return {
    efforts,
    ...(capabilities.modes?.length && (format === 'deepseek' || format === 'qwen') ? { modes: [...new Set(capabilities.modes)] } : {}),
    ...(capabilities.summary && format === 'responses' ? { summary: true } : {}),
  };
}

export function supportsThinking(capabilities: ReasoningCapabilities, mode: ThinkingMode = 'default', effort?: ThinkingEffort) {
  const availableModes = capabilities.modes ?? [
    ...(capabilities.efforts.some((level) => level !== 'none') ? ['enabled'] : []),
    ...(capabilities.efforts.includes('none') ? ['disabled'] : []),
  ];
  return (mode === 'default' || availableModes.includes(mode)) &&
    (effort === undefined || (mode !== 'disabled' && (mode !== 'enabled' || effort !== 'none') && capabilities.efforts.includes(effort)));
}

export function intentThinkingMode(model: ConfiguredModel): ThinkingMode | undefined {
  const format = dialect(model.provider);
  if (format === 'deepseek' || format === 'qwen' || supportsThinking(model.reasoning, 'disabled')) return 'disabled';
  if (model.reasoning.efforts.length === 0 && !model.reasoning.modes?.includes('enabled')) return 'default';
  return undefined;
}

type ThinkingParameters = {
  chat?: { thinking?: { type: 'enabled' | 'disabled' }; enable_thinking?: boolean; reasoning_effort?: ThinkingEffort };
  responses?: { effort?: ThinkingEffort; summary?: 'auto' };
};

export function thinkingParameters(model: ConfiguredModel, mode: ThinkingMode = 'default', effort?: ThinkingEffort, summaries = true): ThinkingParameters {
  const format = dialect(model.provider);
  const capabilities = model.reasoning;
  if (format === 'deepseek') return { chat: {
    ...(mode !== 'default' || effort ? { thinking: { type: mode === 'disabled' || effort === 'none' ? 'disabled' : 'enabled' } } : {}),
    ...(effort ? { reasoning_effort: effort } : {}),
  } };
  if (format === 'qwen') return { chat: mode === 'default' ? {} : { enable_thinking: mode === 'enabled' } };
  const strength = mode === 'disabled' ? 'none' :
    effort ?? (mode === 'enabled' ? capabilities.efforts.find((level) => level !== 'none') : undefined);
  if (format === 'responses') {
    const summary = summaries && capabilities.summary && strength !== 'none' ? 'auto' as const : undefined;
    return { responses: strength || summary ? { effort: strength, summary } : undefined };
  }
  return { chat: strength ? { reasoning_effort: strength } : {} };
}
