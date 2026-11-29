import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

const port = Number(process.env.LOCAL_MOCK_PORT);
const key = process.env.LOCAL_MODEL_KEY;
if (process.env.NODE_ENV === 'production' || !key || !Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('Set LOCAL_MOCK_PORT and LOCAL_MODEL_KEY for the loopback mock provider.');
}

const app = new Hono();
const keyFor = (provider: string) => provider === 'paired-b' ? key + '-b' : key;
const contextCalls: unknown[] = [];
let releaseContext: (() => void) | undefined;
app.get('/context-calls', (c) => c.req.header('Authorization') === 'Bearer ' + key
  ? c.json(contextCalls) : c.notFound());
app.post('/context-release', (c) => {
  if (c.req.header('Authorization') !== 'Bearer ' + key) return c.notFound();
  releaseContext?.();
  return c.body(null, 204);
});
app.get('/healthz', (c) => c.json({ status: 'ok' }));
app.get('/:provider/v1/models', async (c) => {
  const provider = c.req.param('provider');
  if (!['a', 'b', 'paired-b', 'long', 'slow', 'empty'].includes(provider)) return c.notFound();
  if (c.req.header('Authorization') !== 'Bearer ' + keyFor(provider)) return c.json({ error: { message: 'Invalid mock credential' } }, 401);
  if (provider === 'slow') await delay(12_000);
  const models = provider === 'long' ? Array.from({ length: 80 }, (_, i) => 'mock-catalog-' + (i + 1))
    : provider === 'empty' ? [] : ['mock-chat-v1', 'mock-chat-v2', 'mock-family/chat-v3'];
  const cursor = c.req.query('after');
  const offset = cursor ? models.indexOf(cursor) + 1 : 0;
  const page = models.slice(offset, offset + (provider === 'long' ? 20 : 2));
  return c.json({ object: 'list', data: page.map(id => ({ id })), has_more: offset + page.length < models.length,
    last_id: page.at(-1) });
});
app.post('/:provider/v1/chat/completions', async (c) => {
  const provider = c.req.param('provider');
  if (!['a', 'b', 'paired-b'].includes(provider)) return c.notFound();
  if (c.req.header('Authorization') !== 'Bearer ' + keyFor(provider)) {
    return c.json({ error: { message: 'Invalid mock credential' } }, 401);
  }
  const request = await c.req.json();
  const base = { id: 'mock-completion', model: request.model, created: Math.floor(Date.now() / 1000) };
  const parts = [`Mock ${provider.toUpperCase()} / ${request.model}`, ' | first', ' | second', ' | third', ' | complete'];
  if (typeof request.model === 'string' && request.model.startsWith('context-')) {
    contextCalls.push(request);
    if (contextCalls.length > 100) contextCalls.shift();
    const question = request.messages.at(-1).content as string;
    if (question.startsWith('context-hold ')) {
      const gate = Promise.withResolvers<void>();
      releaseContext = gate.resolve;
      const timeout = setTimeout(gate.resolve, 15_000);
      await gate.promise;
      clearTimeout(timeout);
      releaseContext = undefined;
    }
    if (!request.stream) {
      const { previousSummary, transcript } = JSON.parse(question);
      if (JSON.stringify(transcript).includes('context-summary-failure')) return c.json({ error: { message: 'Mock failure' } }, 500);
      const facts: string[] = previousSummary?.facts ?? [];
      if (JSON.stringify(transcript).includes('orchid-73') && !facts.includes('orchid-73')) facts.push('orchid-73');
      const content = JSON.stringify({ goals: [], constraints: [], facts, decisions: [], todos: [] });
      return c.json({ ...base, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
    }
    if (request.model === 'context-minimum') {
      return c.json({ error: { message: 'Input must have at least 301 countable tokens' } }, 400);
    }
    const content = request.messages.some((m: { content: string }) => m.content.includes('orchid-73'))
      ? 'The answer is orchid-73.' : 'Context reply.';
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ data: JSON.stringify({ ...base, choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }) });
      await stream.writeSSE({ data: '[DONE]' });
    });
  }
  if (!request.stream) return c.json({ ...base, object: 'chat.completion', choices: [{
    index: 0, message: { role: 'assistant', content: parts.join('') }, finish_reason: 'stop',
  }] });

  return streamSSE(c, async (stream) => {
    const stop = new AbortController();
    stream.onAbort(() => stop.abort());
    try {
      for (const [index, content] of parts.entries()) {
        if (index) await delay(1500, undefined, { signal: stop.signal });
        await stream.writeSSE({ data: JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{
          index: 0, delta: { content }, finish_reason: index === parts.length - 1 ? 'stop' : null,
        }] }) });
      }
      await stream.writeSSE({ data: '[DONE]' });
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    }
  });
});

serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
