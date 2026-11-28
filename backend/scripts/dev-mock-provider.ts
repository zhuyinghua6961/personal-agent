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
app.get('/healthz', (c) => c.json({ status: 'ok' }));
app.post('/:provider/v1/chat/completions', async (c) => {
  const provider = c.req.param('provider');
  if (provider !== 'a' && provider !== 'b') return c.notFound();
  if (c.req.header('Authorization') !== 'Bearer ' + key) {
    return c.json({ error: { message: 'Invalid mock credential' } }, 401);
  }
  const request = await c.req.json();
  const base = { id: 'mock-completion', model: request.model, created: Math.floor(Date.now() / 1000) };
  const parts = [`Mock ${provider.toUpperCase()} / ${request.model}`, ' | first', ' | second', ' | third', ' | complete'];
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
