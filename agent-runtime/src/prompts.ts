import { createHash } from 'node:crypto';
import { createClient } from 'redis';
import { z } from 'zod';

export type PromptBundle = { 'system.txt': string; 'context-summary.txt': string };
const bundleSchema = z.object({ 'system.txt': z.string().min(1), 'context-summary.txt': z.string().min(1) });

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
