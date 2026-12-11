import { z } from 'zod';

export const minimumInputFields = {
  minimumInputTokens: z.number().int().min(0).max(100_000).optional(),
  minimumInputScope: z.enum(['all', 'non-system', 'upstream']).optional(),
};

const outputTokens = z.number().int().min(1).max(100_000);

export const modelBudgetFields = {
  ...minimumInputFields,
  contextWindow: z.number().int().min(512).max(10_000_000).optional(),
  outputReserve: outputTokens.optional(),
  defaultOutputReserve: outputTokens.optional(),
  tokenizer: z.enum(['o200k_base', 'cl100k_base', 'utf8']).optional(),
};

type MinimumInput = z.infer<z.ZodObject<typeof minimumInputFields>>;
type ModelBudget = z.infer<z.ZodObject<typeof modelBudgetFields>>;

export function modelBudget(model: ModelBudget & { upstreamModel: string }, provider: MinimumInput & { baseUrl: string }) {
  const id = model.upstreamModel.toLowerCase();
  const family = (name: string) => id === name || id.startsWith(name + '-');
  const origin = new URL(provider.baseUrl).origin;
  const verifiedDeepSeek = (origin === 'https://api.lucoo.net' && id === 'deepseek-v4.1-flash') ||
    (origin === 'https://api.deepseek.com' && id === 'deepseek-v4-flash');
  // The application targets a 1,000,000-token window on the tested endpoints.
  // o200k_base is an estimate for DeepSeek; the provider reports actual usage.
  const known = verifiedDeepSeek ? { contextWindow: 1_000_000, tokenizer: 'o200k_base' }
    : family('gpt-4.1') ? { contextWindow: 1_047_576, tokenizer: 'o200k_base', maxOutput: 32_768 }
    : family('gpt-4o') ? { contextWindow: 128_000, tokenizer: 'o200k_base', maxOutput: 16_384 }
    : family('gpt-4-turbo') ? { contextWindow: 128_000, tokenizer: 'cl100k_base', maxOutput: 4_096 }
    : undefined;
  const contextWindow = model.contextWindow ?? known?.contextWindow ?? 8192;
  const minimumInputTokens = model.minimumInputTokens ?? provider.minimumInputTokens ?? 0;
  const quarterWindow = Math.floor(contextWindow / 4);
  let automaticOutput = Math.min(2048, quarterWindow);
  if (model.defaultOutputReserve !== undefined) {
    const desiredOutput = Math.min(model.defaultOutputReserve, known?.maxOutput ?? Infinity);
    const availableOutput = contextWindow - Math.max(1, minimumInputTokens);
    // Keep room for the prompt when the model has a small or unknown context window.
    automaticOutput = desiredOutput <= availableOutput ? desiredOutput : Math.min(quarterWindow, availableOutput);
  }
  const outputReserve = model.outputReserve ?? automaticOutput;
  if (outputReserve <= 0 || outputReserve >= contextWindow || minimumInputTokens > contextWindow - outputReserve) {
    throw new Error('Invalid model token budget.');
  }
  return {
    contextWindow,
    outputReserve,
    tokenizer: model.tokenizer ?? known?.tokenizer ?? 'utf8',
    minimumInputTokens,
    minimumInputScope: model.minimumInputScope ?? provider.minimumInputScope ?? 'upstream',
  };
}
