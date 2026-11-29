import { createHash } from 'node:crypto';
import { createClient } from 'redis';
import { z } from 'zod';

const bundleSchema = z.object({ 'system.txt': z.string().min(1), 'context-summary.txt': z.string().min(1),
  'conversation-title.txt': z.string().min(1).optional(), 'intent.txt': z.string().min(1).optional(), 'ocr.txt': z.string().min(1).optional() });
export type PromptBundle = z.infer<typeof bundleSchema>;

export function redisPromptResolver(url: string) {
  const client = createClient({ url, disableOfflineQueue: true, socket: { connectTimeout: 2000 } });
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
