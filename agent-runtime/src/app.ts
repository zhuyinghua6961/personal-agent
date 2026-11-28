import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compileModelCatalog } from './config.js';
import type { ModelCatalog } from './config.js';
import { configVersionId, errorResponse, streamRequest, upstreamErrorCode } from './contracts.js';
import type { OutboundPolicy } from './outbound.js';
import { createModelProbe, openModelStream } from './provider.js';

export type RuntimeEnv = { Variables: { requestId: string } };
export type RuntimeLog = {
  requestId: string;
  modelId: string;
  durationMs: number;
} & Parameters<Parameters<typeof openModelStream>[0]['onEnd']>[0];

export interface RuntimeOptions {
  serviceToken: string;
  yamlCatalog: ModelCatalog;
  outbound: OutboundPolicy;
  timeoutMs?: number;
  resolveConfigVersion?: (versionId: string, signal: AbortSignal, modelId?: string) => Promise<unknown>;
  registerModelConfigRoutes?: (
    internal: Hono<RuntimeEnv>,
    tools: {
      compileCatalog: (input: unknown) => ModelCatalog;
      probeModel: ReturnType<typeof createModelProbe>;
      outbound: OutboundPolicy;
    },
  ) => void;
  log?: (entry: RuntimeLog) => void;
}

const digest = (token: string) => createHash('sha256').update(token).digest();

export function createRuntimeApp(options: RuntimeOptions) {
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(options.serviceToken)) {
    throw new Error('RUNTIME_SERVICE_TOKEN must be a non-empty Bearer token.');
  }
  const tokenDigest = digest(options.serviceToken);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const app = new Hono<RuntimeEnv>();
  const internal = new Hono<RuntimeEnv>();
  const compileCatalog = (input: unknown) => compileModelCatalog(input, options.outbound);

  async function catalogFor(version: string | undefined, signal: AbortSignal, modelId?: string) {
    if (version === undefined) return options.yamlCatalog;
    if (!options.resolveConfigVersion) throw new Error('Versioned model configuration is unavailable.');
    return compileCatalog(await options.resolveConfigVersion(version, signal, modelId));
  }

  app.use('*', async (c, next) => {
    const supplied = c.req.header('X-Request-Id');
    const requestId = supplied && /^[A-Za-z0-9._-]{1,128}$/.test(supplied) ? supplied : randomUUID();
    c.set('requestId', requestId);
    c.header('X-Request-Id', requestId);
    await next();
  });
  app.onError((_error, c) => errorResponse('UPSTREAM_ERROR', c.get('requestId')));

  internal.use('*', async (c, next) => {
    const token = c.req.header('Authorization')?.match(/^Bearer +([A-Za-z0-9._~+/-]+=*)$/i)?.[1];
    if (!token || !timingSafeEqual(tokenDigest, digest(token))) {
      c.header('WWW-Authenticate', 'Bearer');
      return errorResponse('UNAUTHENTICATED', c.get('requestId'));
    }
    await next();
  });

  internal.get('/models', async (c) => {
    const requestId = c.get('requestId');
    const version = configVersionId.optional().safeParse(c.req.query('configVersionId'));
    if (!version.success) return errorResponse('INVALID_REQUEST', requestId);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([c.req.raw.signal, deadline]);
    try {
      const catalog = await catalogFor(version.data, signal);
      signal.throwIfAborted();
      return c.json({ models: [...catalog.values()].map(({ summary }) => summary) }, 200, {
        'Cache-Control': 'no-store',
      });
    } catch (error) {
      return errorResponse(upstreamErrorCode(error, deadline), requestId);
    }
  });

  internal.post('/llm/stream', bodyLimit({
    maxSize: 129 * 1024,
    onError: (c) => {
      c.header('Connection', 'close');
      return errorResponse('PAYLOAD_TOO_LARGE', c.get('requestId'));
    },
  }), async (c) => {
    const requestId = c.get('requestId');
    const contentType = c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') return errorResponse('INVALID_REQUEST', requestId);
    const request = streamRequest.safeParse(await c.req.json().catch(() => undefined));
    if (!request.success) return errorResponse('INVALID_REQUEST', requestId);

    const { modelId, messages, configVersionId: version } = request.data;
    const started = Date.now();
    const callerSignal = c.req.raw.signal;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([callerSignal, deadline]);
    const onEnd: Parameters<typeof openModelStream>[0]['onEnd'] = (outcome) => {
      options.log?.({ ...outcome, requestId, modelId, durationMs: Date.now() - started });
    };
    try {
      const catalog = await catalogFor(version, signal, modelId);
      signal.throwIfAborted();
      const model = catalog.get(modelId);
      if (!model) return errorResponse('MODEL_NOT_FOUND', requestId);
      const body = await openModelStream({
        model, policy: options.outbound, messages, requestId, callerSignal, deadline, onEnd,
      });
      return new Response(body, {
        headers: {
          'X-Request-Id': requestId,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, no-transform',
          'X-Accel-Buffering': 'no',
        },
      });
    } catch (error) {
      if (callerSignal.aborted) {
        onEnd({ status: 'cancelled' });
        return new Response(null, { status: 499 });
      }
      const code = upstreamErrorCode(error, deadline);
      onEnd({ status: 'error', code });
      return errorResponse(code, requestId);
    }
  });

  options.registerModelConfigRoutes?.(internal, {
    compileCatalog,
    probeModel: createModelProbe(options.outbound, Math.min(timeoutMs, 10_000)),
    outbound: options.outbound,
  });
  app.route('/internal/v1', internal);
  return app;
}
