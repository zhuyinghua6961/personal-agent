import { z } from 'zod';

export const thinkingMode = z.enum(['default', 'enabled', 'disabled']);
export const thinkingEffort = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const thinkingConfig = z.strictObject({
  protocol: z.enum(['deepseek', 'qwen', 'openai']),
  modes: z.array(thinkingMode.exclude(['default'])).min(1).max(2),
  defaultMode: thinkingMode.optional(),
  efforts: z.array(thinkingEffort).max(6).optional(),
  defaultEffort: thinkingEffort.optional(),
  summary: z.boolean().optional(),
}).refine(({ protocol, modes, defaultMode, efforts, defaultEffort, summary }) =>
  (summary === undefined || protocol === 'openai') &&
  (!defaultMode || defaultMode === 'default' || modes.includes(defaultMode)) &&
  (!defaultEffort || efforts?.includes(defaultEffort)) &&
  (protocol === 'deepseek' ? (efforts ?? []).every((effort) => effort === 'high' || effort === 'max') :
    protocol === 'qwen' ? !efforts?.length : !efforts?.includes('max')));
export type ThinkingConfig = z.infer<typeof thinkingConfig>;
export type ThinkingMode = z.infer<typeof thinkingMode>;
export type ThinkingEffort = z.infer<typeof thinkingEffort>;

export function thinkingParameters(config?: ThinkingConfig, mode: ThinkingMode = 'default', effort?: ThinkingEffort): { thinking?: { type: 'enabled' | 'disabled' }; enable_thinking?: boolean; reasoning_effort?: string } {
  const resolved = mode === 'default' ? config?.defaultMode ?? 'default' : mode;
  const strength = resolved === 'disabled' ? undefined : effort ?? config?.defaultEffort;
  if (!config) return {};
  if (config.protocol === 'openai') {
    if (resolved === 'disabled') return { reasoning_effort: 'none' };
    const level = strength ?? (resolved === 'enabled' ? config.efforts?.[0] ?? 'medium' : undefined);
    return level ? { reasoning_effort: level } : {};
  }
  const toggle: { thinking?: { type: 'enabled' | 'disabled' }; enable_thinking?: boolean } = resolved !== 'default' || strength
    ? config.protocol === 'deepseek' ? { thinking: { type: resolved === 'disabled' ? 'disabled' : 'enabled' } }
      : { enable_thinking: resolved !== 'disabled' }
    : {};
  return { ...toggle, ...(strength ? { reasoning_effort: strength } : {}) };
}
