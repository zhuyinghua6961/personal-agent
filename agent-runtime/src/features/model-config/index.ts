import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { RuntimeOptions } from '../../app.js';
import { modelId, modelIdSegment, errorResponse } from '../../contracts.js';
import { listProviderModels } from './directory.js';
import { minimumInputFields, modelBudgetFields } from '../../model-budget.js';

const storedProvider = z.strictObject({
  id: z.string().regex(modelIdSegment),
  name: z.string().min(1),
  protocol: z.literal('openai-compatible'),
  baseUrl: z.string().min(1),
  includeUsage: z.boolean().optional(),
  webTools: z.literal('deepseek').optional(),
  enabled: z.boolean().optional(),
  credentialRef: z.string().min(1).optional(),
  ...minimumInputFields,
  models: z.array(z.strictObject({
    id: z.string().regex(modelIdSegment),
    name: z.string().min(1),
    upstreamModel: z.string().min(1),
    enabled: z.boolean(),
    webTools: z.boolean().optional(),
    webThinking: z.boolean().optional(),
    ...modelBudgetFields,
  })),
});
const storedVersion = z.strictObject({ versionId: z.string(), providers: z.array(storedProvider) });
const testRequest = z.strictObject({ provider: storedProvider, modelId });
const discoveryRequest = z.strictObject({
  providerId: z.string().regex(modelIdSegment),
  baseUrl: z.string().max(2048),
  apiKey: z.string().max(8192).regex(/^[\x21-\x7e]+$/).optional(),
  credentialRef: z.string().min(1).optional(),
}).refine(({ apiKey, credentialRef }) => Boolean(apiKey) !== Boolean(credentialRef));
type StoredProvider = z.infer<typeof storedProvider>;

export type CredentialResolver = (binding: { providerId: string; origin: string }, reference: string,
  signal: AbortSignal) => Promise<string | undefined>;

async function loadResolver(env: NodeJS.ProcessEnv): Promise<CredentialResolver> {
  const directory = env.MODEL_CONFIG_DEV_SECRET_DIR;
  const modulePath = env.MODEL_CONFIG_SECRET_MODULE;
  if (directory && modulePath) throw new Error('Select one model credential store.');
  if (directory && env.NODE_ENV !== 'production' && isAbsolute(directory)) {
    return async ({ providerId, origin }, reference, signal) => {
      const id = /^dev:([0-9a-f-]{36})$/.exec(reference)?.[1];
      if (!id) return undefined;
      const stored: unknown = await readFile(join(directory, id), { encoding: 'utf8', signal })
        .then((source) => JSON.parse(source))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
      const record = z.object({ providerId: z.string(), origin: z.string(), apiKey: z.string() }).safeParse(stored);
      if (record.success && record.data.providerId === providerId && record.data.origin === origin) {
        return record.data.apiKey;
      }
      return undefined;
    };
  }
  if (modulePath && isAbsolute(modulePath)) {
    const resolve = (await import(pathToFileURL(modulePath).href)).default;
    if (typeof resolve === 'function') return resolve as CredentialResolver;
  }
  throw new Error('Configure a model credential resolver for Runtime.');
}

export async function modelConfigRuntimeOptions(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Pick<RuntimeOptions, 'resolveConfigVersion' | 'registerModelConfigRoutes'>> {
  const backend = env.MODEL_CONFIG_BACKEND_URL;
  const token = env.MODEL_CONFIG_READ_TOKEN;
  if (!backend && !token) return {};
  if (!backend || !token || token === env.RUNTIME_SERVICE_TOKEN || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error('Configure the model configuration backend URL and a separate read token.');
  }
  const url = new URL(backend);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.href !== url.origin + '/' ||
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:' && env.NODE_ENV !== 'production'))) {
    throw new Error('Invalid model configuration backend URL.');
  }
  const resolve = await loadResolver(env);

  async function resolveProvider({ credentialRef, ...provider }: StoredProvider, signal: AbortSignal) {
    const apiKey = credentialRef && await resolve({ providerId: provider.id, origin: new URL(provider.baseUrl).origin },
      credentialRef, signal);
    if (!apiKey || !/^[\x21-\x7e]+$/.test(apiKey)) return undefined;
    return { ...provider, apiKey };
  }

  return {
    async resolveConfigVersion(versionId, callerSignal, modelId) {
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(5_000)]);
      const response = await fetch(new URL(`/internal/v1/model-config/versions/${encodeURIComponent(versionId)}`, url), {
        headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal,
      });
      if (!response.ok) throw new Error('Model configuration lookup failed.');
      const version = storedVersion.parse(await response.json());
      if (version.versionId !== versionId) throw new Error('Unexpected model configuration version.');
      const candidates = version.providers.filter((entry) => entry.enabled !== false && entry.models.some((model) =>
        model.enabled && (!modelId || modelId === entry.id + '/' + model.id)));
      const resolved = await Promise.allSettled(candidates.map((entry) => resolveProvider(entry, signal)));
      const providers = resolved.flatMap((entry) => entry.status === 'fulfilled' && entry.value ? [entry.value] : []);
      if (candidates.length && !providers.length) throw new Error('Model configuration credential is unavailable.');
      return { providers };
    },
    registerModelConfigRoutes(internal, { compileCatalog, probeModel, outbound }) {
      const limit = bodyLimit({ maxSize: 128 * 1024,
        onError: (c) => errorResponse('PAYLOAD_TOO_LARGE', c.get('requestId')) });

      internal.post('/model-config/discover', limit, async (c) => {
        const input = discoveryRequest.safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) return errorResponse('INVALID_REQUEST', c.get('requestId'));
        c.header('Cache-Control', 'no-store');
        const { providerId, baseUrl, credentialRef } = input.data;
        let url: URL;
        try {
          url = outbound.validateBaseUrl(baseUrl);
        } catch {
          return c.json({ errorCode: 'MODEL_PROVIDER_URL_REJECTED' });
        }
        const deadline = AbortSignal.timeout(10_000);
        const signal = AbortSignal.any([c.req.raw.signal, deadline]);
        try {
          const apiKey = input.data.apiKey ?? await resolve({ providerId, origin: url.origin }, credentialRef!, signal);
          if (!apiKey || !/^[\x21-\x7e]+$/.test(apiKey)) return c.json({ errorCode: 'MODEL_CREDENTIAL_REQUIRED' });
          return c.json(await listProviderModels(outbound.fetchFor(baseUrl), url, apiKey, signal));
        } catch {
          return c.json({ errorCode: deadline.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR' });
        }
      });

      internal.post('/model-config/validate', limit, async (c) => {
        const input = z.strictObject({ baseUrl: z.string() }).safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) return errorResponse('INVALID_REQUEST', c.get('requestId'));
        try {
          compileCatalog({ providers: [{ id: 'validation', name: 'Validation', protocol: 'openai-compatible',
            baseUrl: input.data.baseUrl, models: [] }] });
          return c.body(null, 204);
        } catch {
          return errorResponse('INVALID_REQUEST', c.get('requestId'));
        }
      });

      internal.post('/model-config/tests', limit, async (c) => {
        const input = testRequest.safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) return errorResponse('INVALID_REQUEST', c.get('requestId'));
        const started = performance.now();
        const failed = (errorCode: string) => c.json({ ok: false, latencyMs: Math.round(performance.now() - started),
          errorCode }, 200, { 'Cache-Control': 'no-store' });
        const { provider, modelId: id } = input.data;
        const model = provider.models.find((entry) => entry.enabled && `${provider.id}/${entry.id}` === id);
        if (!model) return errorResponse('MODEL_NOT_FOUND', c.get('requestId'));
        const deadline = AbortSignal.timeout(12_000);
        const signal = AbortSignal.any([c.req.raw.signal, deadline]);
        try {
          const resolved = await resolveProvider({ ...provider, models: [model] }, signal);
          if (!resolved) return failed('MODEL_CREDENTIAL_REQUIRED');
          let catalog;
          try {
            catalog = compileCatalog({ providers: [resolved] });
          } catch {
            return failed('MODEL_PROVIDER_URL_REJECTED');
          }
          const configured = catalog.get(id);
          if (!configured) return errorResponse('MODEL_NOT_FOUND', c.get('requestId'));
          const result = await probeModel(configured, signal);
          return c.json({ ...result, latencyMs: Math.round(performance.now() - started) }, 200, { 'Cache-Control': 'no-store' });
        } catch {
          return failed(deadline.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR');
        }
      });
    },
  };
}
