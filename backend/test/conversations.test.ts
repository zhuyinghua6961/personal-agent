import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { startLocalJwks } from '../scripts/local-identity.js';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { createConfiguredConversationRegistrar, ConversationStore } from '../src/features/conversations/index.js';
import { runMigrations } from '../src/migrate.js';

async function listen(t: TestContext, app: { fetch: Hono['fetch'] }) {
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    if ('closeAllConnections' in server) server.closeAllConnections();
  }));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

type Frame = { id: string; event: string; data: Record<string, unknown> };

function receive(response: Response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.equal(response.headers.get('cache-control'), 'no-cache, no-store, no-transform');
  assert.ok(response.body);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return async (event: string): Promise<Frame> => {
    while (true) {
      const index = buffer.indexOf('\n\n');
      if (index === -1) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false, `stream closed before ${event}`);
        buffer += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (frame.startsWith(':')) continue;
      const [name, data, id] = frame.split('\n');
      assert.equal(name, `event: ${event}`);
      assert.match(id, /^id: [1-9]\d*$/);
      return { id: id.slice(4), event, data: JSON.parse(data.slice(6)) };
    }
  };
}

test('cloud conversation API, independent worker, and two-device replay', { timeout: 20_000 }, async (t) => {
  const address = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  assert.ok(address, 'Set TEST_DATABASE_URL or DATABASE_URL to a local PostgreSQL database');
  const schema = `conversations_test_${randomUUID().replaceAll('-', '')}`;
  const base = createPool(address);
  const url = new URL(address);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = createPool(url.href);
  t.after(async () => {
    await db.end();
    await base.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await base.end();
  });
  await base.query(`CREATE SCHEMA ${schema}`);
  assert.ok((await runMigrations(db)).includes('0040_conversations.sql'));
  const secretDir = await mkdtemp(join(tmpdir(), 'personal-agent-conversations-'));
  t.after(() => rm(secretDir, { recursive: true, force: true }));

  const jwks = await startLocalJwks();
  t.after(jwks.close);
  const oidc = {
    issuer: jwks.origin, jwksUrl: jwks.url, userAudience: 'user-api', adminAudience: 'admin-api',
    adminClientId: 'admin-web', adminClientClaim: 'client_id' as const,
  };
  const [a, b, other] = await Promise.all(['same-account', 'same-account', 'other-account'].map((sub, device) =>
    jwks.mint({ iss: oidc.issuer, aud: oidc.userAudience, sub, device })));
  const modelId = 'mock/stream';
  const originalVersion = randomUUID();
  const newVersion = randomUUID();
  const secondChunk = Promise.withResolvers<void>();
  const finalChunk = Promise.withResolvers<void>();
  const runtimeRequests: Array<{ configVersionId: string; messages: Array<{ role: string; content: string }> }> = [];
  const catalogVersions: Array<string | undefined> = [];
  const mockRuntime = new Hono();
  mockRuntime.use('*', async (c, next) => {
    assert.equal(c.req.header('Authorization'), 'Bearer local-runtime-token');
    assert.match(c.req.header('X-Request-Id') ?? '', /^[a-f0-9-]{36}$/);
    await next();
  });
  mockRuntime.get('/internal/v1/models', (c) => {
    catalogVersions.push(c.req.query('configVersionId'));
    return c.json({ models: [{ id: modelId, name: 'Mock', providerId: 'mock', providerName: 'Mock runtime' }] });
  });
  mockRuntime.post('/internal/v1/llm/stream', async (c) => {
    const body = await c.req.json() as typeof runtimeRequests[number];
    const firstTurn = runtimeRequests.push(body) === 1;
    return streamSSE(c, async (stream) => {
      if (!firstTurn) {
        await stream.writeSSE({ event: 'delta', data: JSON.stringify({ text: 'Partial response' }) });
        await stream.writeSSE({ event: 'error', data: JSON.stringify({ code: 'UPSTREAM_TIMEOUT' }) });
        return;
      }
      await stream.writeSSE({ event: 'delta', data: JSON.stringify({ text: 'First ' }) });
      await secondChunk.promise;
      await stream.writeSSE({ event: 'delta', data: JSON.stringify({ text: 'while A is offline ' }) });
      await finalChunk.promise;
      await stream.writeSSE({ event: 'delta', data: JSON.stringify({ text: 'and so is B.' }) });
      await stream.writeSSE({ event: 'done', data: JSON.stringify({ usage: null }) });
    });
  });
  const runtimeOrigin = await listen(t, mockRuntime);
  const env = {
    DATABASE_URL: url.href, LLM_RUNTIME_URL: runtimeOrigin, RUNTIME_SERVICE_TOKEN: 'local-runtime-token',
    MODEL_CONFIG_READ_TOKEN: 'local-model-read-token', MODEL_CONFIG_DEV_SECRET_DIR: secretDir, NODE_ENV: 'test',
  };
  const app = createApp({ db, oidc, registerRoutes: createConfiguredConversationRegistrar(env) });
  const origin = await listen(t, app);
  const requests = new AbortController();
  t.after(() => {
    requests.abort();
    secondChunk.resolve();
    finalChunk.resolve();
  });

  function request(path: string, token: string, init: RequestInit = {}) {
    return fetch(`${origin}/v1${path}`, {
      ...init, signal: AbortSignal.any([requests.signal, AbortSignal.timeout(8_000), ...(init.signal ? [init.signal] : [])]),
      headers: { Authorization: `Bearer ${token}`, ...init.headers },
    });
  }
  async function json(response: Response, status: number) {
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
  }
  const turn = (id: string, token: string, key: string, content = 'Question', model = modelId) =>
    request(`/conversations/${id}/turns`, token, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ content, modelId: model }),
    });

  await db.query(`INSERT INTO model_config_versions (id, providers, published_by, reason)
    VALUES ($1, '[]', 'demo', 'initial'), ($2, '[]', 'demo', 'update')`, [originalVersion, newVersion]);
  await db.query('INSERT INTO model_config_active (version_id) VALUES ($1)', [originalVersion]);
  const snapshot = await json(await request('/conversations', b), 200);
  assert.deepEqual(snapshot, { conversations: [], lastEventId: '0' });
  const deviceA = new AbortController();
  const deviceB = new AbortController();
  const [readA, readB] = await Promise.all([
    request('/events?after=0', a, { signal: deviceA.signal }).then(receive),
    request(`/events?after=${snapshot.lastEventId}`, b, { signal: deviceB.signal }).then(receive),
  ]);
  const { id } = await json(await request('/conversations', a, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Weekend' }),
  }), 201);
  const path = `/conversations/${id}`;
  const missingModel = await json(await turn(id, a, 'unknown', 'Question', 'mock/disabled'), 404);
  assert.equal(missingModel.error.code, 'MODEL_NOT_FOUND');

  const submissions = await Promise.all([turn(id, a, 'same-key'), turn(id, b, 'same-key')]);
  const [ids, repeated] = await Promise.all(submissions.map((response) => json(response, 202)));
  assert.deepEqual(ids, repeated);
  const [busy, conflict] = await Promise.all([
    turn(id, a, 'another-key').then((response) => json(response, 409)),
    turn(id, b, 'same-key', 'Changed').then((response) => json(response, 409)),
  ]);
  assert.equal(busy.error.code, 'TURN_IN_PROGRESS');
  assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.deepEqual(await json(await request(path, b), 200).then(({ messages }) => messages), [
    { id: ids.userMessageId, turnId: ids.turnId, role: 'user', content: 'Question' },
    { id: ids.assistantMessageId, turnId: ids.turnId, role: 'assistant', content: '', modelId, status: 'queued' },
  ]);
  assert.equal((await db.query('SELECT config_version_id FROM conversation_turns')).rows[0].config_version_id, originalVersion);
  assert.ok(catalogVersions.length > 0 && catalogVersions.every((version) => version === originalVersion));
  await db.query('UPDATE model_config_active SET version_id = $1', [newVersion]);

  const backendDir = fileURLToPath(new URL('../', import.meta.url));
  const workers = Array.from({ length: 2 }, () => spawn(process.execPath,
    ['--import', 'tsx', 'src/features/conversations/worker-main.ts'], {
      cwd: backendDir, env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'inherit'],
    }));
  async function stopWorkers() {
    await Promise.all(workers.map(async (worker) => {
      if (worker.exitCode !== null || worker.signalCode !== null) return;
      const exited = once(worker, 'exit');
      worker.kill('SIGTERM');
      await exited;
    }));
  }
  t.after(stopWorkers);

  const sharedEvents = ['conversation.created', 'turn.queued', 'turn.started', 'message.delta'];
  for (const [index, event] of sharedEvents.entries()) {
    const [fromA, fromB] = await Promise.all([readA(event), readB(event)]);
    assert.deepEqual(fromA, fromB);
    assert.equal(fromA.id, String(index + 1));
    if (event === 'message.delta') assert.deepEqual(fromB.data, {
      conversationId: id, turnId: ids.turnId, assistantMessageId: ids.assistantMessageId, text: 'First ',
    });
  }
  deviceA.abort();
  secondChunk.resolve();
  const latestB = await readB('message.delta');
  assert.equal(latestB.id, '5');
  assert.equal(latestB.data.text, 'while A is offline ');
  const detailAtDisconnect = await json(await request(path, b), 200);
  assert.equal(detailAtDisconnect.lastEventId, latestB.id);
  assert.equal(detailAtDisconnect.messages[1].content, 'First while A is offline ');
  deviceB.abort();
  finalChunk.resolve();

  let completed = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    const detail = await json(await request(path, b), 200);
    if (detail.messages[1].status === 'completed') {
      assert.equal(detail.lastEventId, '7');
      assert.equal(detail.messages[1].content, 'First while A is offline and so is B.');
      completed = true;
      break;
    }
    await delay(30);
  }
  assert.ok(completed, 'generation completed with both devices offline');
  const resume = new AbortController();
  const readReconnected = receive(await request('/events?after=0', b, {
    headers: { 'Last-Event-ID': latestB.id }, signal: resume.signal,
  }));
  const replayDelta = await readReconnected('message.delta');
  assert.equal(replayDelta.id, '6');
  assert.equal(replayDelta.data.assistantMessageId, ids.assistantMessageId);
  assert.equal(replayDelta.data.text, 'and so is B.');
  assert.equal((await readReconnected('turn.completed')).id, '7');
  assert.deepEqual(runtimeRequests, [{ modelId, configVersionId: originalVersion, messages: [{ role: 'user', content: 'Question' }] }]);
  t.diagnostic('A and B received the same reply. Generation continued after A disconnected. B replayed exactly the missing events.');

  const lateRetry = await json(await turn(id, b, 'same-key'), 202);
  assert.deepEqual(lateRetry, ids);
  const concurrent = await Promise.all([turn(id, a, 'new-a', 'Follow-up'), turn(id, b, 'new-b', 'Follow-up')]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [202, 409]);
  for (const response of concurrent) await response.json();
  await readReconnected('turn.queued');
  await readReconnected('turn.started');
  await readReconnected('message.delta');
  const failed = await readReconnected('turn.failed');
  assert.equal((failed.data.error as { code: string }).code, 'UPSTREAM_TIMEOUT');
  assert.deepEqual(runtimeRequests[1].messages, [
    { role: 'user', content: 'Question' }, { role: 'assistant', content: 'First while A is offline and so is B.' },
    { role: 'user', content: 'Follow-up' },
  ]);
  assert.equal(runtimeRequests[1].configVersionId, newVersion);
  const detail = await json(await request(path, a), 200);
  assert.equal(detail.messages[3].content, 'Partial response');
  assert.equal(detail.messages[3].status, 'failed');
  t.diagnostic('Concurrent submissions, idempotent retries, pinned model versions, and partial failure passed.');
  resume.abort();

  assert.equal((await json(await request(path, other), 404)).error.code, 'CONVERSATION_NOT_FOUND');
  assert.equal((await json(await turn(id, other, 'same-key'), 404)).error.code, 'CONVERSATION_NOT_FOUND');
  assert.deepEqual(await json(await request('/conversations', other), 200), { conversations: [], lastEventId: '0' });
  assert.equal((await json(await request('/events?after=7', other), 400)).error.code, 'INVALID_REQUEST');
  const smallRetention = new ConversationStore(db, 2);
  const otherConversations = await Promise.all(['One', 'Two', 'Three'].map((title) => smallRetention.create('other-account', title)));
  assert.equal((await json(await request('/events?after=0', other), 410)).error.code, 'CURSOR_EXPIRED');
  const otherEvents = new AbortController();
  const readOther = receive(await request('/events?after=1', other, { signal: otherEvents.signal }));
  for (const expectedId of ['2', '3']) {
    const event = await readOther('conversation.created');
    assert.equal(event.id, expectedId);
    assert.ok(otherConversations.some((conversation) => conversation.id === (event.data.conversation as { id: string }).id));
  }
  otherEvents.abort();
  t.diagnostic('Cross-account reads and writes were rejected. Other-account streams were isolated and expired cursors returned 410.');

  await stopWorkers();
  const abandoned = await json(await turn(id, a, 'abandoned'), 202);
  const store = new ConversationStore(db);
  const claimed = await store.claim(1000);
  assert.ok(claimed && 'turn' in claimed);
  assert.equal(claimed.turn.turnId, abandoned.turnId);
  assert.equal(await store.appendDelta(claimed.turn, 'Already saved'), true);
  await db.query(`UPDATE conversation_turns SET lease_expires_at = clock_timestamp() - interval '1 second'
    WHERE id = $1`, [abandoned.turnId]);
  assert.deepEqual(await store.claim(1000), { recovered: true });
  assert.equal(await store.appendDelta(claimed.turn, 'Stale write'), false);
  const recovered = await json(await request(path, a), 200);
  assert.equal(recovered.messages.at(-1).status, 'failed');
  assert.equal(recovered.messages.at(-1).content, 'Already saved');
  const eventsAfterFailure = await store.eventPage('same-account', detail.lastEventId);
  assert.deepEqual(eventsAfterFailure.at(-1)?.data, {
    conversationId: id, turnId: abandoned.turnId, assistantMessageId: abandoned.assistantMessageId,
    updatedAt: recovered.conversation.updatedAt,
    error: { code: 'GENERATION_INTERRUPTED', message: 'Generation was interrupted' },
  });
  t.diagnostic('Expired generation leases were recovered and stale worker writes were rejected.');
});
