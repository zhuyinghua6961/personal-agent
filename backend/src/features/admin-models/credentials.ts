import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ModelCredentials } from './config.js';

export async function loadCredentialWriter(env: NodeJS.ProcessEnv): Promise<ModelCredentials> {
  const directory = env.MODEL_CONFIG_DEV_SECRET_DIR;
  const modulePath = env.MODEL_CONFIG_SECRET_MODULE;
  if (directory && modulePath) throw new Error('Select one model credential store.');
  if (directory && env.NODE_ENV !== 'production' && isAbsolute(directory)) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    return {
      async write(binding, apiKey) {
        const id = randomUUID();
        await writeFile(join(directory, id), JSON.stringify({ ...binding, apiKey }), { mode: 0o600, flag: 'wx' });
        return `dev:${id}`;
      },
      async exists(binding, reference) {
        const id = /^dev:([0-9a-f-]{36})$/.exec(reference)?.[1];
        if (!id) return false;
        let source: string;
        try {
          source = await readFile(join(directory, id), 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        }
        const data = JSON.parse(source);
        return data.providerId === binding.providerId && data.origin === binding.origin &&
          typeof data.apiKey === 'string' && data.apiKey.length > 0;
      },
    };
  }
  if (modulePath && isAbsolute(modulePath)) {
    const credentials = (await import(pathToFileURL(modulePath).href)).default as ModelCredentials;
    if (typeof credentials?.write === 'function' && typeof credentials?.exists === 'function') return credentials;
  }
  throw new Error('Configure a model credential store for the backend.');
}
