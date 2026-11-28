import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { createRuntimeApp } from '../../agent-runtime/src/app.js';
import { modelConfigRuntimeOptions } from '../../agent-runtime/src/features/model-config/index.js';
import { createOutboundPolicy } from '../../agent-runtime/src/outbound.js';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { registerRoutes as accounts } from '../src/features/admin-accounts/index.js';
import { createModelConfigRegistrar, getActiveConfigVersionId } from '../src/features/admin-models/index.js';
import { createLlmRegistrar, createRuntimeClientFromEnv } from '../src/features/llm/index.js';
import { runMigrations } from '../src/migrate.js';
import { startLocalJwks } from './local-identity.js';

if (process.env.NODE_ENV === 'production') throw new Error('The model config preview is for local development.');
const databaseUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Set TEST_DATABASE_URL to a PostgreSQL database that permits CREATE SCHEMA.');
const schema = `model_preview_${randomUUID().replaceAll('-', '')}`;
const url = new URL(databaseUrl);
url.searchParams.set('options', `-c search_path=${schema}`);
const base = createPool(databaseUrl);
const db = createPool(url.href);
const directory = await mkdtemp(join(tmpdir(), 'personal-agent-model-preview-'));
const cleanup: Array<() => void | Promise<void>> = [
  () => rm(directory, { recursive: true, force: true }),
  () => base.end(),
  async () => { await base.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); },
  () => db.end(),
];

async function listen(app: { fetch: Hono['fetch'] }) {
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  cleanup.push(() => { server.close(); if ('closeAllConnections' in server) server.closeAllConnections(); });
  await once(server, 'listening');
  const info = server.address();
  if (!info || typeof info === 'string') throw new Error('No TCP port allocated.');
  return `http://127.0.0.1:${info.port}`;
}

async function mock(label: string) {
  const app = new Hono();
  app.post('/custom/v1/chat/completions', async (c) => {
    if (c.req.header('Authorization') !== 'Bearer local-model-key') return c.json({ error: { message: 'Invalid credential' } }, 401);
    const request = await c.req.json();
    const base = { id: 'mock', model: request.model, created: 1 };
    if (!request.stream) return c.json({ ...base, object: 'chat.completion', choices: [{ index: 0,
      message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] });
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ data: JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0,
        delta: { content: `${label} / ${request.model}` }, finish_reason: 'stop' }] }) });
      await stream.writeSSE({ data: '[DONE]' });
    });
  });
  return listen(app);
}

try {
  await base.query(`CREATE SCHEMA ${schema}`);
  await runMigrations(db);
  const identity = await startLocalJwks();
  cleanup.push(identity.close);
  const oidc = { issuer: identity.origin, jwksUrl: identity.url, userAudience: 'preview-user', adminAudience: 'preview-admin',
    adminClientId: 'preview-admin-web', adminClientClaim: 'client_id' as const };
  await db.query("INSERT INTO accounts (id, email, role) VALUES ('preview-owner', 'owner@example.test', 'owner'), ('preview-operator', 'operator@example.test', 'operator')");
  const [primary, secondary] = await Promise.all([mock('Mock A'), mock('Mock B')]);
  const yaml = join(directory, 'providers.yaml');
  await writeFile(yaml, JSON.stringify({ providers: [[primary, 'mock-a', 'Mock A'], [secondary, 'mock-b', 'Mock B']]
    .map(([origin, id, name]) => ({ id, name, protocol: 'openai-compatible', baseUrl: `${origin}/custom/v1`,
      apiKey: '${PREVIEW_MODEL_KEY}', models: [{ id: 'chat', name: `${name} Chat`, upstreamModel: 'mock-chat', enabled: true }] })) }));
  const dev = new Hono();
  dev.get('/v1/local-model-config', async (c) => {
    const sub = c.req.query('role') === 'operator' ? 'preview-operator' : 'preview-owner';
    const accessToken = await identity.mint({ iss: oidc.issuer, aud: oidc.adminAudience, sub, client_id: oidc.adminClientId });
    const session = JSON.stringify({ access_token: accessToken, token_type: 'Bearer', profile: { sub },
      expires_at: Math.floor(Date.now() / 1000) + 600 });
    const storage = `oidc.user:${oidc.issuer}:${oidc.adminClientId}`;
    const nonce = randomUUID();
    c.header('Cache-Control', 'no-store');
    c.header('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'`);
    return c.html(`<!doctype html><script nonce="${nonce}">sessionStorage.setItem(${JSON.stringify(storage)}, ${JSON.stringify(session)});location.replace('/models');</script>`);
  });
  let backend: ReturnType<typeof createApp>;
  const origin = await listen({ fetch: (request) => new URL(request.url).pathname === '/v1/local-model-config'
    ? dev.fetch(request) : backend.fetch(request) });
  const env = { NODE_ENV: 'development', MODEL_CONFIG_READ_TOKEN: randomUUID(), RUNTIME_SERVICE_TOKEN: randomUUID(),
    MODEL_CONFIG_BACKEND_URL: origin, MODEL_CONFIG_YAML_PATH: yaml, MODEL_CONFIG_BOOTSTRAP_ACTOR_ID: 'preview-owner',
    MODEL_CONFIG_DEV_SECRET_DIR: join(directory, 'secrets'), PREVIEW_MODEL_KEY: 'local-model-key', LLM_RUNTIME_URL: '' };
  env.LLM_RUNTIME_URL = await listen(createRuntimeApp({ ...await modelConfigRuntimeOptions(env), serviceToken: env.RUNTIME_SERVICE_TOKEN,
    outbound: createOutboundPolicy([primary, secondary]), yamlCatalog: new Map() }));
  backend = createApp({ db, oidc, registerRoutes(groups) {
    accounts(groups);
    createModelConfigRegistrar(env)(groups);
    createLlmRegistrar({ client: createRuntimeClientFromEnv(env), getActiveConfigVersionId: () => getActiveConfigVersionId(db, env) })(groups);
  } });
  await getActiveConfigVersionId(db, env);
  const port = process.env.MODEL_CONFIG_PREVIEW_PORT ?? '5181';
  const cwd = fileURLToPath(new URL('../../frontend/admin/', import.meta.url));
  const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', port], {
    cwd, stdio: 'inherit', env: { ...process.env, ADMIN_BACKEND_URL: origin, VITE_OIDC_AUTHORITY: oidc.issuer,
      VITE_OIDC_CLIENT_ID: oidc.adminClientId, VITE_OIDC_AUDIENCE: oidc.adminAudience },
  });
  cleanup.push(() => { vite.kill(); });
  const stopped = new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  console.log(`Model config preview: http://127.0.0.1:${port}/v1/local-model-config`);
  await Promise.race([stopped, once(vite, 'exit')]);
} finally {
  for (const release of cleanup.reverse()) await release();
}
