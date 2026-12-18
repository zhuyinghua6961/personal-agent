import { createHash } from 'node:crypto';
import { createClient } from 'redis';
import { z } from 'zod';
import { timeouts } from './timeouts.js';

const bundleSchema = z.object({ 'system.txt': z.string().min(1), 'context-summary.txt': z.string().min(1),
  'conversation-title.txt': z.string().min(1).optional(), 'intent.txt': z.string().min(1).optional(), 'ocr.txt': z.string().min(1).optional(),
  'follow-up-questions.txt': z.string().min(1).optional(),
  'profile-preferences.txt': z.string().min(1).optional(),
  'profile-style-concise.txt': z.string().min(1).optional(),
  'profile-style-professional.txt': z.string().min(1).optional(),
  'profile-style-detailed.txt': z.string().min(1).optional(),
  'profile-style-casual.txt': z.string().min(1).optional(),
  'profile-language-zh-CN.txt': z.string().min(1).optional(),
  'profile-language-en.txt': z.string().min(1).optional(),
});
export type PromptBundle = z.infer<typeof bundleSchema>;

export function redisPromptResolver(url: string) {
  const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS } });
  client.on('error', () => {});
  void client.connect().catch(() => {});
  return async (version: string, signal: AbortSignal): Promise<PromptBundle> => {
    const data = await client.withCommandOptions({ abortSignal: signal }).get('personal-agent:{prompts}:version:' + version);
    if (!data || createHash('sha256').update(data).digest('hex') !== version) {
      throw new Error('Prompt version is unavailable.');
    }
    return bundleSchema.parse(JSON.parse(data));
  };
}
