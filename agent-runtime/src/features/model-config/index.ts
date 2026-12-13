import { openBillingMeter } from '../../billing-meter.js';
import { deadlineSignal, timeouts } from '../../timeouts.js';
import { deepSeekBinding } from '../../builtin-tools.js';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { RuntimeOptions } from '../../app.js';
import { modelId, modelIdSegment, errorResponse } from '../../contracts.js';
import { listProviderModels } from './directory.js';
import { minimumInputFields } from '../../model-budget.js';
import { identifyReasoning, supportsThinking, thinkingEffort } from '../../thinking.js';
import { providerModelSchema, providerProtocol, webToolsProtocol } from '../../config.js';

const storedProvider = z.strictObject({
  id: z.string().regex(modelIdSegment),
  name: z.string().min(1),
  protocol: providerProtocol,
  baseUrl: z.string().min(1),
  includeUsage: z.boolean().optional(),
  webTools: webToolsProtocol.optional(),
  enabled: z.boolean().optional(),
  credentialRef: z.string().min(1).optional(),
  ...minimumInputFields,
  models: z.array(providerModelSchema),
});
const storedVersion = z.strictObject({ versionId: z.string(), providers: z.array(storedProvider) });
const testRequest = z.strictObject({ provider: storedProvider, modelId, thinkingEffort: thinkingEffort.optional(), vision: z.boolean().optional() });
const capabilityRequest = storedProvider.pick({
  id: true, baseUrl: true, protocol: true, webTools: true, credentialRef: true, enabled: true,
}).extend({
  models: z.array(providerModelSchema.pick({ id: true, upstreamModel: true, reasoning: true })).max(200),
});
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
): Promise<Pick<RuntimeOptions, 'resolveConfigVersion' | 'registerModelConfigRoutes' | 'resolveBuiltinKey' | 'reportModelCall' | 'billing'>> {
  const backend = env.MODEL_CONFIG_BACKEND_URL;
  const token = env.MODEL_CONFIG_READ_TOKEN;
  if (!backend && !token && !env.BILLING_METERING_TOKEN) return {};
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
    billing: openBillingMeter(env, url),
    async reportModelCall(call) {
      const signal = AbortSignal.timeout(timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS);
      for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
        try {
          const response = await fetch(new URL('/internal/v1/model-calls', url), {
            method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            redirect: 'error', signal, body: JSON.stringify(call),
          });
          await response.body?.cancel();
          if (response.ok) return;
          if (response.status < 500) break;
        } catch {
          // Retry delivery with the same call ID.
        }
      }
      console.error(JSON.stringify({ event: 'model_call_delivery_failed', id: call.id, requestId: call.requestId }));
    },
    async resolveBuiltinKey(callerSignal) {
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS)]);
      const response = await fetch(new URL('/internal/v1/builtin-tools/credential', url), {
        headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal,
      });
      if (!response.ok) throw new Error('Built-in credential lookup failed.');
      const { credentialRef } = z.object({ credentialRef: z.string().nullable() }).parse(await response.json());
      return credentialRef ? resolve(deepSeekBinding, credentialRef, signal) : undefined;
    },
    async resolveConfigVersion(versionId, callerSignal, modelId) {
      const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS)]);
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
        const deadline = deadlineSignal(c.get('deadlineMs'), timeouts.AUX_LLM_CALL_TIMEOUT_SECONDS);
        const signal = AbortSignal.any([c.req.raw.signal, deadline]);
        try {
          const apiKey = input.data.apiKey ?? await resolve({ providerId, origin: url.origin }, credentialRef!, signal);
          if (!apiKey || !/^[\x21-\x7e]+$/.test(apiKey)) return c.json({ errorCode: 'MODEL_CREDENTIAL_REQUIRED' });
          const directory = await listProviderModels(outbound.fetchFor(baseUrl), url, apiKey, signal);
          if ('errorCode' in directory) return c.json(directory);
          return c.json({ models: directory.models, names: directory.names });
        } catch {
          return c.json({ errorCode: deadline.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR' });
        }
      });

      internal.post('/model-config/capabilities', limit, async (c) => {
        const input = capabilityRequest.safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) return errorResponse('INVALID_REQUEST', c.get('requestId'));
        const { models, ...provider } = input.data;
        const signal = AbortSignal.any([c.req.raw.signal, deadlineSignal(c.get('deadlineMs'), timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS)]);
        // Manual entry works with providers that have no catalog or no catalog permission.
        const directory = provider.enabled !== false && provider.credentialRef
          ? await (async () => {
            const url = outbound.validateBaseUrl(provider.baseUrl);
            const resolved = await resolveProvider({ ...provider, name: provider.id, models: [] }, signal);
            if (resolved) return listProviderModels(outbound.fetchFor(provider.baseUrl), url, resolved.apiKey, signal);
          })().catch(() => undefined)
          : undefined;
        const reported = directory && 'reasoning' in directory ? directory.reasoning : undefined;
        const detected = models.map((model) => {
          const metadata = reported ? reported.get(model.upstreamModel) : model.reasoning;
          return [model.id, identifyReasoning(provider, model.upstreamModel, metadata)];
        });
        return c.json(Object.fromEntries(detected), 200, { 'Cache-Control': 'no-store' });
      });

      internal.post('/model-config/validate', limit, async (c) => {
        const input = z.strictObject({ baseUrl: z.string(), protocol: providerProtocol }).safeParse(await c.req.json().catch(() => undefined));
        if (!input.success) return errorResponse('INVALID_REQUEST', c.get('requestId'));
        try {
          compileCatalog({ providers: [{ id: 'validation', name: 'Validation',
            ...input.data, models: [] }] });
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
        const deadline = deadlineSignal(c.get('deadlineMs'), timeouts.AUX_LLM_CALL_TIMEOUT_SECONDS);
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
          const effort = input.data.thinkingEffort;
          if (!supportsThinking(configured.reasoning, 'default', effort)) return failed('THINKING_UNAVAILABLE');
          const result = await probeModel(configured, signal, effort, input.data.vision);
          return c.json({ ...result, latencyMs: Math.round(performance.now() - started) }, 200, { 'Cache-Control': 'no-store' });
        } catch {
          return failed(deadline.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR');
        }
      });
    },
  };
}
