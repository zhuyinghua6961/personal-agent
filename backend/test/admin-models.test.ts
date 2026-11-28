import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { stringify } from 'yaml';
import { createRuntimeApp } from '../../agent-runtime/src/app.js';
import { modelConfigRuntimeOptions } from '../../agent-runtime/src/features/model-config/index.js';
import { createOutboundPolicy } from '../../agent-runtime/src/outbound.js';
import { startLocalJwks } from '../scripts/local-identity.js';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { registerRoutes as registerAccounts } from '../src/features/admin-accounts/index.js';
import { createModelConfigRegistrar, getActiveConfigVersionId } from '../src/features/admin-models/index.js';
import { ConversationStore, createConfiguredConversationRegistrar, runConversationWorker } from '../src/features/conversations/index.js';
import { createRuntimeGenerator } from '../src/features/conversations/runtime.js';
import { createLlmRegistrar, createRuntimeClientFromEnv } from '../src/features/llm/index.js';
import { runMigrations } from '../src/migrate.js';

async function listen(t: TestContext, app: { fetch: Hono['fetch'] }) {
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(() => {
    server.close();
    if ('closeAllConnections' in server) server.closeAllConnections();
  });
  return `http://127.0.0.1:${address.port}`;
}

const initialKey = 'local-mock-initial-credential';
const rotatedKey = 'local-mock-rotated-credential';
const wrongKey = 'local-mock-wrong-credential';

async function provider(t: TestContext, key: string, label: string, hold?: Promise<void>) {
  const calls: Array<{ model: string; stream: boolean }> = [];
  const app = new Hono();
  app.post('/custom/api/chat/completions', async (c) => {
    const body = await c.req.json();
    if (c.req.header('authorization') !== `Bearer ${key}`) return c.json({ error: { message: key } }, 401);
    calls.push({ model: body.model, stream: body.stream === true });
    const base = { id: 'mock', model: body.model, created: 1 };
    if (!body.stream) {
      assert.equal(body.max_tokens, 8);
      assert.equal(body.messages[0].content, 'Reply with OK.');
      return c.json({ ...base, object: 'chat.completion', choices: [{ index: 0,
        message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] });
    }
    return streamSSE(c, async (sse) => {
      const chunk = { ...base, object: 'chat.completion.chunk' };
      await sse.writeSSE({ data: JSON.stringify({ ...chunk, choices: [{ index: 0,
        delta: { content: label }, finish_reason: null }] }) });
      if (body.messages.at(-1)?.content === 'hold') await hold;
      await sse.writeSSE({ data: JSON.stringify({ ...chunk, choices: [{ index: 0,
        delta: { content: `-${body.model}` }, finish_reason: 'stop' }] }) });
      await sse.writeSSE({ data: '[DONE]' });
    });
  });
  return { origin: await listen(t, app), calls };
}

test('model config API pins real Runtime requests and keeps credentials out of public responses', { timeout: 30_000 }, async (t) => {
  const address = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  assert.ok(address, 'Set TEST_DATABASE_URL to a PostgreSQL database with CREATE SCHEMA permission');
  const base = createPool(address);
  const schema = `models_test_${randomUUID().replaceAll('-', '')}`;
  await base.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(address);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = createPool(url.href);
  t.after(async () => {
    await db.end();
    await base.query(`DROP SCHEMA ${schema} CASCADE`);
    await base.end();
  });
  await runMigrations(db);
  const directory = await mkdtemp(join(tmpdir(), 'personal-agent-models-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const hold = Promise.withResolvers<void>();
  t.after(() => hold.resolve());
  const [first, second] = await Promise.all([provider(t, initialKey, 'initial', hold.promise),
    provider(t, rotatedKey, 'rotated')]);
  const yaml = join(directory, 'models.yaml');
  const secrets = join(directory, 'secrets');
  const model = { id: 'stable', name: 'Stable', upstreamModel: 'model-a', enabled: true };
  const initial = { id: 'mock', name: 'Mock', protocol: 'openai-compatible', baseUrl: `${first.origin}/custom/api`,
    includeUsage: false, models: [model] };
  await writeFile(yaml, stringify({ providers: [{ ...initial, apiKey: '${LOCAL_MOCK_KEY}' }] }));

  const identity = await startLocalJwks();
  t.after(identity.close);
  const oidc = { issuer: identity.origin, jwksUrl: identity.url, userAudience: 'user-api', adminAudience: 'admin-api',
    adminClientId: 'admin-web', adminClientClaim: 'client_id' as const };
  const [owner, operator, user] = await Promise.all([
    identity.mint({ iss: oidc.issuer, aud: oidc.adminAudience, sub: 'owner', client_id: oidc.adminClientId }),
    identity.mint({ iss: oidc.issuer, aud: oidc.adminAudience, sub: 'operator', client_id: oidc.adminClientId }),
    identity.mint({ iss: oidc.issuer, aud: oidc.userAudience, sub: 'user' }),
  ]);
  await db.query("INSERT INTO accounts (id, role) VALUES ('owner', 'owner'), ('operator', 'operator')");
  const env = { NODE_ENV: 'test', MODEL_CONFIG_READ_TOKEN: 'model-config-read-token', RUNTIME_SERVICE_TOKEN: 'runtime-token',
    MODEL_CONFIG_YAML_PATH: yaml, MODEL_CONFIG_DEV_SECRET_DIR: secrets, MODEL_CONFIG_BOOTSTRAP_ACTOR_ID: 'owner',
    LOCAL_MOCK_KEY: initialKey, MODEL_CONFIG_BACKEND_URL: '', LLM_RUNTIME_URL: '' };
  let backend: ReturnType<typeof createApp>;
  env.MODEL_CONFIG_BACKEND_URL = await listen(t, { fetch: (request) => backend.fetch(request) });
  const runtime = createRuntimeApp({ ...await modelConfigRuntimeOptions(env), serviceToken: env.RUNTIME_SERVICE_TOKEN,
    outbound: createOutboundPolicy([first.origin, second.origin]), yamlCatalog: new Map(), timeoutMs: 5_000 });
  env.LLM_RUNTIME_URL = await listen(t, runtime);
  const client = createRuntimeClientFromEnv(env)!;
  backend = createApp({ db, oidc, registerRoutes(groups) {
    registerAccounts(groups);
    createModelConfigRegistrar(env)(groups);
    createLlmRegistrar({ client, getActiveConfigVersionId: () => getActiveConfigVersionId(db, env) })(groups);
    createConfiguredConversationRegistrar(env)(groups);
  } });

  const root = '/v1/admin/model-config';
  const request = (path: string, token: string, method = 'GET', body?: object, extraHeaders?: Record<string, string>) =>
    fetch(env.MODEL_CONFIG_BACKEND_URL + path, { method, signal: AbortSignal.timeout(8_000),
      headers: { Authorization: `Bearer ${token}`, ...(body && { 'Content-Type': 'application/json' }), ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body) });
  async function json(response: Response, status: number, isPrivate = false) {
    const body = await response.text();
    assert.equal([initialKey, rotatedKey, wrongKey].some((key) => body.includes(key)), false, 'API key appeared in a response');
    if (!isPrivate) assert.doesNotMatch(body, /credentialRef|dev:[a-f0-9-]{36}/);
    assert.equal(response.status, status, body);
    return JSON.parse(body);
  }

  await json(await request(root, user), 401);
  const { activeVersionId: v1, draft } = await json(await request(root, operator), 200);
  assert.equal(draft.providers[0].hasApiKey, true);
  assert.equal(draft.providers[0].includeUsage, false);
  const versionPath = `/internal/v1/model-config/versions/${v1}`;
  await json(await request(versionPath, owner), 401);
  await json(await request(versionPath, env.RUNTIME_SERVICE_TOKEN), 401);
  const v1Private = await json(await request(versionPath, env.MODEL_CONFIG_READ_TOKEN), 200, true);
  assert.match(v1Private.providers[0].credentialRef, /^dev:/);
  await json(await request(`${root}/draft`, operator, 'PUT', { revision: draft.revision, providers: [initial] }), 403);
  assert.deepEqual(await json(await request('/v1/models', user), 200).then(({ models }) => models.map((m: { id: string }) => m.id)),
    ['mock/stable']);
  const chat = (content: string, id = 'mock/stable') => request('/v1/chat/stream', user, 'POST',
    { modelId: id, messages: [{ role: 'user', content }] });
  const streaming = await chat('hold');
  assert.equal(streaming.status, 200);
  const reader = streaming.body!.getReader();
  const decoder = new TextDecoder();
  let streamText = '';
  while (!streamText.includes('initial')) {
    const next = await reader.read();
    assert.equal(next.done, false);
    streamText += decoder.decode(next.value, { stream: true });
  }
  const { id: conversationId } = await json(await request('/v1/conversations', user, 'POST', {}), 201);
  const { turnId } = await json(await request(`/v1/conversations/${conversationId}/turns`, user, 'POST',
    { content: 'queued', modelId: 'mock/stable' }, { 'Idempotency-Key': randomUUID() }), 202);
  const turn = await db.query('SELECT config_version_id, status FROM conversation_turns WHERE id = $1', [turnId]);
  assert.deepEqual(turn.rows, [{ config_version_id: v1, status: 'queued' }]);

  const change = { ...initial, baseUrl: `${second.origin}/custom/api`, models: [
    { ...model, upstreamModel: 'model-b' }, { ...model, id: 'new', upstreamModel: 'new-model' },
  ] };
  const testModel = (revision: number) => request(`${root}/draft/tests`, owner, 'POST', { revision, modelId: 'mock/stable' });
  const saveDraft = (revision: number, providers: object[]) => request(`${root}/draft`, owner, 'PUT', { revision, providers });
  const writeKey = (revision: number, apiKey = rotatedKey) =>
    request(`${root}/draft/providers/mock/credential`, owner, 'PUT', { revision, apiKey });
  const publish = (revision: number) => request(`${root}/publish`, owner, 'POST',
    { revision, expectedActiveVersionId: v1, reason: 'Release B' });
  const urlDraft = await json(await saveDraft(draft.revision, [{ ...change, baseUrl: 'http://127.0.0.1:1/api' }]), 200);
  assert.equal((await json(await writeKey(urlDraft.revision), 400)).error.code, 'MODEL_PROVIDER_URL_REJECTED');
  const saved = await json(await saveDraft(urlDraft.revision, [change]), 200);
  assert.equal(saved.providers[0].hasApiKey, false);
  assert.equal((await json(await publish(saved.revision), 400)).error.code, 'MODEL_CREDENTIAL_REQUIRED');
  assert.equal((await json(await testModel(saved.revision), 200)).errorCode, 'MODEL_CREDENTIAL_REQUIRED');
  assert.equal(second.calls.length, 0);
  assert.equal((await json(await writeKey(draft.revision), 409)).error.code, 'REVISION_CONFLICT');
  const wrong = await json(await writeKey(saved.revision, wrongKey), 200);
  const failed = await json(await testModel(wrong.revision), 200);
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, 'UPSTREAM_ERROR');
  const updated = await json(await writeKey(wrong.revision), 200);
  assert.deepEqual(updated, { revision: wrong.revision + 1, hasApiKey: true });
  const probe = await json(await testModel(updated.revision), 200);
  assert.equal(probe.ok, true);
  assert.equal(typeof probe.latencyMs, 'number');
  assert.deepEqual(second.calls, [{ model: 'model-b', stream: false }]);

  const competing = await Promise.all([publish(updated.revision), publish(updated.revision)]);
  const [success, conflict] = competing.sort((a, b) => a.status - b.status);
  const { versionId: v2 } = await json(success, 201);
  assert.notEqual(v2, v1);
  assert.equal((await json(conflict, 409)).error.code, 'REVISION_CONFLICT');
  assert.equal((await json(await request(root, owner), 200)).activeVersionId, v2);
  assert.deepEqual(await json(await request('/v1/models', user), 200).then(({ models }) => models.map((m: { id: string }) => m.id)),
    ['mock/stable', 'mock/new']);
  const fresh = await chat('fresh');
  assert.equal(fresh.status, 200);
  const freshText = await fresh.text();
  assert.match(freshText, /rotated/);
  assert.match(freshText, /-model-b/);
  hold.resolve();
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    streamText += decoder.decode(next.value, { stream: true });
  }
  assert.match(streamText, /-model-a/);
  assert.match(streamText, /event: done/);

  const stop = new AbortController();
  const worker = runConversationWorker({ store: new ConversationStore(db), generate: createRuntimeGenerator(client),
    signal: stop.signal, pollMs: 20 });
  try {
    for (let attempts = 0; attempts < 150; attempts++) {
      const current = (await db.query('SELECT status FROM conversation_turns WHERE id = $1', [turnId])).rows[0].status;
      if (current === 'completed' || current === 'failed') break;
      await delay(20);
    }
    const detail = await json(await request(`/v1/conversations/${conversationId}`, user), 200);
    assert.equal(detail.messages.at(-1).content, 'initial-model-a');
    assert.equal(detail.messages.at(-1).status, 'completed');
  } finally {
    stop.abort();
    await worker;
  }

  const rollback = (targetVersionId: string, expectedActiveVersionId: string) => request(`${root}/rollback`, owner, 'POST',
    { targetVersionId, expectedActiveVersionId, reason: 'Restore A' });
  const { versionId: v3 } = await json(await rollback(v1, v2), 201);
  assert.notEqual(v3, v1);
  const v3Private = await json(await request(`/internal/v1/model-config/versions/${v3}`, env.MODEL_CONFIG_READ_TOKEN), 200, true);
  assert.deepEqual(v3Private.providers, v1Private.providers);
  assert.match(await (await chat('after rollback')).text(), /-model-a/);
  assert.equal((await json(await chat('removed', 'mock/new'), 404)).error.code, 'MODEL_NOT_FOUND');
  const history = await json(await request(`${root}/versions?limit=2`, operator), 200);
  assert.deepEqual(history.items.map((item: { versionId: string }) => item.versionId), [v3, v2]);
  assert.equal(history.items[0].rollbackOf, v1);
  assert.equal((await json(await request(`${root}/versions?cursor=${history.nextCursor}`, operator), 200)).items[0].versionId, v1);
  const rotatedFile = await Promise.all((await readdir(secrets)).map(async (file) =>
    (await readFile(join(secrets, file), 'utf8')).includes(rotatedKey) ? file : undefined));
  await rm(join(secrets, rotatedFile.find(Boolean)!));
  assert.equal((await json(await rollback(v2, v3), 400)).error.code, 'MODEL_CREDENTIAL_REQUIRED');
  assert.equal((await json(await request(root, owner), 200)).activeVersionId, v3);
  const audit = await json(await request('/v1/admin/audit-events', owner), 200);
  assert.equal(audit.items.filter((event: { action: string }) => event.action === 'model_config.publish').length, 2);
  assert.equal(audit.items.filter((event: { action: string }) => event.action === 'model_config.rollback').length, 1);
  assert.ok(audit.items.some((event: { action: string; result: string }) => event.action === 'model_config.credential_update' && event.result === 'success'));
  assert.ok(audit.items.some((event: { action: string; result: string }) => event.action === 'model_config.test' && event.result === 'success'));
});
