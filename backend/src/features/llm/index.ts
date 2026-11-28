import { bodyLimit } from 'hono/body-limit';
import type { RegisterRoutes } from '../../routes.js';
import { getActiveConfigVersionId } from '../admin-models/index.js';
import {
  createRuntimeClientFromEnv, llmError,
} from './runtime-client.js';
import type { ChatRequest, RuntimeCall, RuntimeClient } from './runtime-client.js';

export { createRuntimeClient, createRuntimeClientFromEnv } from './runtime-client.js';
export type { ChatMessage, ChatRequest, ModelSummary, RuntimeCall, RuntimeClient } from './runtime-client.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validChat(value: unknown): value is ChatRequest {
  return record(value) &&
    Object.keys(value).length === 2 &&
    typeof value.modelId === 'string' &&
    /^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/.test(value.modelId) &&
    Array.isArray(value.messages) &&
    value.messages.length >= 1 && value.messages.length <= 50 &&
    value.messages.every((message: unknown) => record(message) &&
      Object.keys(message).length === 2 &&
      (message.role === 'user' || message.role === 'assistant') &&
      typeof message.content === 'string' && message.content.trim().length > 0) &&
    value.messages.at(-1).role === 'user';
}

interface LlmOptions {
  client?: RuntimeClient;
  getActiveConfigVersionId?: (call: RuntimeCall) => Promise<string | null>;
}

export function createLlmRegistrar({ client, getActiveConfigVersionId }: LlmOptions): RegisterRoutes {
  function runtime() {
    if (!client) throw llmError('UPSTREAM_ERROR');
    return client;
  }

  async function selectVersion(call: RuntimeCall): Promise<RuntimeCall> {
    try {
      const configVersionId = await getActiveConfigVersionId?.(call);
      return { ...call, configVersionId };
    } catch (error) {
      call.signal.throwIfAborted();
      throw llmError(error instanceof Error && error.name === 'TimeoutError'
        ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR');
    }
  }

  return ({ user }) => {
    user.get('/models', async (c) => {
      const call = { requestId: c.get('requestId'), signal: c.req.raw.signal };
      try {
        const models = await runtime().listModels(await selectVersion(call));
        return c.json(models, 200, { 'Cache-Control': 'no-store' });
      } catch (error) {
        if (call.signal.aborted) return new Response(null, { status: 499 });
        throw error;
      }
    });

    user.post('/chat/stream', bodyLimit({
      maxSize: 128 * 1024,
      onError: (c) => {
        c.header('Connection', 'close');
        throw llmError('PAYLOAD_TOO_LARGE');
      },
    }), async (c) => {
      const contentType = c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
      if (contentType !== 'application/json') throw llmError('INVALID_REQUEST');
      const request: unknown = await c.req.json().catch(() => undefined);
      if (!validChat(request)) throw llmError('INVALID_REQUEST');
      const call = { requestId: c.get('requestId'), signal: c.req.raw.signal };
      let body: ReadableStream<Uint8Array>;
      try {
        body = await runtime().streamChat(request, await selectVersion(call));
      } catch (error) {
        if (call.signal.aborted) return new Response(null, { status: 499 });
        throw error;
      }
      return new Response(body, {
        headers: {
          'X-Request-Id': call.requestId,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, no-transform',
          'X-Accel-Buffering': 'no',
        },
      });
    });
  };
}

export const registerRoutes: RegisterRoutes = (context) =>
  createLlmRegistrar({ client: createRuntimeClientFromEnv(),
    getActiveConfigVersionId: () => getActiveConfigVersionId(context.db) })(context);
