import { setTimeout as delay } from 'node:timers/promises';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import type { Context } from 'hono';
import { AppError } from '../../errors.js';
import type { BackendEnv, RegisterRoutes } from '../../routes.js';
import { getActiveConfigVersionId } from '../admin-models/index.js';
import { createRuntimeClientFromEnv, llmError } from '../llm/runtime-client.js';
import { invalidPostgresText, invalidRequest, MAX_RUNTIME_BODY_BYTES } from './contracts.js';
import { ConversationStore, type PrepareTurn } from './store.js';

export { ConversationStore } from './store.js';
export { runConversationWorker } from './worker.js';

const limit = bodyLimit({
  maxSize: MAX_RUNTIME_BODY_BYTES,
  onError: () => { throw llmError('PAYLOAD_TOO_LARGE'); },
});

async function readBody(c: Context<BackendEnv>): Promise<Record<string, unknown>> {
  if (c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw invalidRequest();
  }
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidRequest();
  return body as Record<string, unknown>;
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !invalidPostgresText.test(value);
}

function conversationId(c: Context<BackendEnv>) {
  const id = c.req.param('id');
  if (!id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
    throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
  }
  return id.toLowerCase();
}

function eventCursor(c: Context<BackendEnv>) {
  const value = c.req.header('Last-Event-ID') ?? c.req.query('after') ?? '0';
  if (!/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n) throw invalidRequest();
  return BigInt(value).toString();
}

export function createConversationRegistrar({ store, prepareTurn }: {
  store: ConversationStore;
  prepareTurn: PrepareTurn;
}): RegisterRoutes {
  return ({ user }) => {
    user.post('/conversations', limit, async (c) => {
      const body = await readBody(c);
      if (Object.keys(body).some((key) => key !== 'title') ||
          ('title' in body && (!validText(body.title) || body.title.length > 200))) throw invalidRequest();
      const title = typeof body.title === 'string' ? body.title : 'New conversation';
      return c.json(await store.create(c.get('account').id, title), 201);
    });

    user.get('/conversations', async (c) => c.json(await store.list(c.get('account').id)));

    user.get('/conversations/:id', async (c) => c.json(await store.detail(c.get('account').id, conversationId(c))));

    user.post('/conversations/:id/turns', limit, async (c) => {
      const id = conversationId(c);
      const key = c.req.header('Idempotency-Key');
      const { content, modelId, ...extra } = await readBody(c);
      if (!key || key.length > 200 || !validText(content) || Object.keys(extra).length > 0 ||
          typeof modelId !== 'string' || !/^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/.test(modelId)) {
        throw invalidRequest();
      }
      const ids = await store.enqueue(c.get('account').id, id, key, { content, modelId }, c.get('requestId'), prepareTurn);
      return c.json(ids, 202);
    });

    user.get('/events', async (c) => {
      const accountId = c.get('account').id;
      let after = eventCursor(c);
      let events = await store.eventPage(accountId, after);
      c.header('X-Accel-Buffering', 'no');
      const response = streamSSE(c, async (stream) => {
        const disconnect = new AbortController();
        stream.onAbort(() => disconnect.abort());
        const signal = AbortSignal.any([disconnect.signal, c.req.raw.signal]);
        try {
          await stream.write(': connected\n\n');
          let nextHeartbeat = Date.now() + 15_000;
          while (!signal.aborted && !stream.aborted) {
            for (const { id, event, data } of events) {
              if (signal.aborted || stream.aborted) return;
              await stream.writeSSE({ id, event, data: JSON.stringify(data) });
              after = id;
            }
            if (events.length < 100) await delay(250, undefined, { signal });
            if (Date.now() >= nextHeartbeat) {
              await stream.write(': heartbeat\n\n');
              nextHeartbeat = Date.now() + 15_000;
            }
            events = await store.eventPage(accountId, after);
          }
        } catch (error) {
          if (signal.aborted || stream.aborted) return;
          const { code, message } = error instanceof AppError ? error
            : { code: 'INTERNAL_ERROR', message: 'Internal server error' };
          await stream.writeSSE({ event: 'error', data: JSON.stringify({ code, message }) });
        }
      });
      response.headers.set('Cache-Control', 'no-cache, no-store, no-transform');
      return response;
    });
  };
}

export function createConfiguredConversationRegistrar(env: NodeJS.ProcessEnv = process.env): RegisterRoutes {
  const client = createRuntimeClientFromEnv(env);
  return (groups) => createConversationRegistrar({
    store: new ConversationStore(groups.db),
    async prepareTurn(modelId, requestId) {
      if (!client) throw llmError('UPSTREAM_ERROR');
      const configVersionId = await getActiveConfigVersionId(groups.db, env);
      const signal = AbortSignal.timeout(5_000);
      const { models } = await client.listModels({ requestId, configVersionId, signal }).catch((error: unknown) => {
        if (signal.aborted) throw llmError('UPSTREAM_TIMEOUT');
        throw error;
      });
      if (!models.some((model) => model.id === modelId)) throw llmError('MODEL_NOT_FOUND');
      return configVersionId;
    },
  })(groups);
}

export const registerRoutes: RegisterRoutes = (groups) => createConfiguredConversationRegistrar()(groups);
