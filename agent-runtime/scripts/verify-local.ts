import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server, RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { stringify } from 'yaml';
import { createApp } from '../../backend/src/app.js';
import { createPool } from '../../backend/src/db.js';
import { createLlmRegistrar, createRuntimeClient, registerRoutes } from '../../backend/src/features/llm/index.js';
import { createRuntimeApp } from '../src/app.js';
import type { RuntimeLog } from '../src/app.js';
import { loadYamlCatalog } from '../src/config.js';
import { createOutboundPolicy } from '../src/outbound.js';
import { httpServerOptions, loadTimeouts } from '../src/timeouts.js';

const shortUploads = createServer(httpServerOptions(loadTimeouts({ FILE_IO_TIMEOUT_SECONDS: '1', SERVICE_CONTROL_TIMEOUT_SECONDS: '5' })));
assert.equal(shortUploads.headersTimeout, 1_000);
assert.equal(shortUploads.requestTimeout, 1_000);
console.log('PASS Runtime HTTP options support a file timeout shorter than the control timeout');

const databaseUrl = process.env.TEST_DATABASE_URL;
assert(databaseUrl, 'Set TEST_DATABASE_URL to a local PostgreSQL database with schema creation permission.');
const pool = createPool(databaseUrl);
const schema = `llm_check_${randomBytes(8).toString('hex')}`;
const isolatedUrl = new URL(databaseUrl);
isolatedUrl.searchParams.set('options', `-c search_path=${schema}`);
const isolatedPool = createPool(isolatedUrl.href);
const directory = await mkdtemp(join(tmpdir(), 'personal-agent-llm-'));
const servers: Server[] = [];
const serviceToken = 'local-runtime-token';
const version = randomUUID();
const logs: RuntimeLog[] = [];
const calls: Array<{ provider: string; auth?: string; path?: string; body: Record<string, unknown> }> = [];
const cancelled = Promise.withResolvers<void>();
const cancelledBeforeHeaders = Promise.withResolvers<void>();
const seenBeforeHeaders = Promise.withResolvers<void>();

async function listen(server: Server) {
  servers.push(server);
  if (!server.listening) await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function http(handler: RequestListener) {
  return listen(createServer(handler).listen(0, '127.0.0.1'));
}

function provider(id: string, usage: boolean) {
  return http(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const body = JSON.parse(Buffer.concat(buffers).toString('utf8'));
    calls.push({ provider: id, auth: req.headers.authorization, path: req.url, body });
    const content = body.messages.at(-1).content;
    if (content === 'reject') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'private provider diagnostics' } }));
      return;
    }
    if (content === 'redirect') {
      res.writeHead(302, { Location: redirectDestination });
      res.end();
      return;
    }
    if (content === 'timeout') return;
    if (content === 'hold-headers') {
      res.on('close', () => cancelledBeforeHeaders.resolve());
      seenBeforeHeaders.resolve();
      return;
    }
    if (body.stream !== true) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (payload: object) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    const delta = (text: string) => send({ id, choices: [{ index: 0, delta: { content: text } }] });
    delta(`${id} `);
    if (content === 'cancel') {
      res.on('close', () => cancelled.resolve());
      return;
    }
    if (content === 'late-timeout') return;
    if (content === 'late-error') {
      send({ error: { message: 'private provider diagnostics' } });
    } else if (content !== 'truncated') {
      delta('reply');
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      if (usage) send({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 } });
      if (content === 'split-cache-usage') send({ choices: [], usage: { prompt_tokens_details: { cached_tokens: 6 } } });
    }
    res.end('data: [DONE]\n\n');
  });
}

function token(issuer: string, privateKey: ReturnType<typeof generateKeyPairSync>['privateKey']) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const encoded = `${encode({ alg: 'RS256', kid: 'local' })}.${encode({
    iss: issuer, sub: 'llm-local-user', aud: 'user-api', exp: Math.floor(Date.now() / 1000) + 60,
  })}`;
  return `${encoded}.${sign('RSA-SHA256', Buffer.from(encoded), privateKey).toString('base64url')}`;
}

function sse(text: string) {
  return text.trim().split('\n\n').map((frame) => {
    const [name, data] = frame.split('\n');
    return [name.slice('event: '.length), JSON.parse(data.slice('data: '.length))];
  });
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  const { error } = await response.json();
  assert.equal(error.code, code);
  assert.equal(error.requestId, response.headers.get('X-Request-Id'));
  assert(!JSON.stringify(error).includes('private provider diagnostics'));
}

async function within<T>(promise: Promise<T>): Promise<T> {
  const timeout = AbortSignal.timeout(2500);
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timeout.addEventListener('abort', () => reject(new Error('Timed out waiting for local cancellation.')));
    }),
  ]);
}

let redirectDestination = '';
let redirectHits = 0;
const initialRuntimeUrl = process.env.LLM_RUNTIME_URL;
const initialServiceToken = process.env.RUNTIME_SERVICE_TOKEN;
try {
  await pool.query(`CREATE SCHEMA "${schema}"`);
  await isolatedPool.query(await readFile(new URL('../../backend/migrations/0001_accounts.sql', import.meta.url), 'utf8'));
  const [alpha, beta] = await Promise.all([provider('alpha', true), provider('beta', false)]);
  redirectDestination = await http((_req, res) => { redirectHits++; res.end(); });
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = await http((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'local' }] }));
  });
  const config = {
    providers: [
      {
        id: 'alpha', name: 'Alpha', protocol: 'openai-compatible', baseUrl: `${alpha}/custom/v1/`,
        apiKey: '${MOCK_ALPHA_KEY}', models: [
          { id: 'small', upstreamModel: 'alpha-real-name', name: 'Alpha Small', enabled: true },
          { id: 'disabled', upstreamModel: 'alpha-disabled', name: 'Disabled', enabled: false },
        ],
      },
      {
        id: 'beta', name: 'Beta', protocol: 'openai-compatible', baseUrl: `${beta}/api/v1`,
        apiKey: '${MOCK_BETA_KEY}', includeUsage: false, models: [
          { id: 'fast', upstreamModel: 'beta-real-name', name: 'Beta Fast', enabled: true },
        ],
      },
    ],
  };
  const configPath = join(directory, 'providers.yaml');
  await writeFile(configPath, stringify(config), { mode: 0o600 });
  const outbound = createOutboundPolicy([alpha, beta]);
  await assert.rejects(loadYamlCatalog(configPath, outbound, {}), /Missing or invalid API key/);
  assert.throws(() => createOutboundPolicy().validateBaseUrl('https://127.0.0.1/v1'), /private address/);
  const yamlCatalog = await loadYamlCatalog(configPath, outbound, {
    MOCK_ALPHA_KEY: 'alpha-test-key', MOCK_BETA_KEY: 'beta-test-key',
  });
  const runtime = createRuntimeApp({
    serviceToken, outbound, yamlCatalog, timeoutMs: 900,
    resolveConfigVersion: async (id) => {
      assert.equal(id, version);
      return { providers: [{ ...config.providers[1], apiKey: 'beta-version-key' }] };
    },
    registerModelConfigRoutes(internal, { probeModel }) {
      internal.post('/model-config/tests', async (c) => {
        return c.json(await probeModel(yamlCatalog.get('alpha/small')!, c.req.raw.signal));
      });
    },
    log: (entry) => logs.push(entry),
  });
  const runtimeUrl = await http(getRequestListener(runtime.fetch));
  const runtimeHeaders = { Authorization: `Bearer ${serviceToken}`, 'X-Request-Id': 'local-runtime-check' };
  const oidc = {
    issuer, jwksUrl: new URL('/jwks', issuer), userAudience: 'user-api',
    adminAudience: 'admin-api', adminClientId: 'admin-client', adminClientClaim: 'client_id' as const,
  };
  const backend = async (registrar: typeof registerRoutes) => {
    const app = createApp({ db: isolatedPool, oidc, registerRoutes: registrar });
    return http(getRequestListener(app.fetch));
  };
  process.env.LLM_RUNTIME_URL = runtimeUrl;
  process.env.RUNTIME_SERVICE_TOKEN = serviceToken;
  const backendUrl = await backend(registerRoutes);
  const auth = { Authorization: `Bearer ${token(issuer, privateKey)}` };
  const chatHeaders = { ...auth, 'Content-Type': 'application/json' };
  const chat = (modelId: string, content: string, signal?: AbortSignal, base = backendUrl) =>
    fetch(`${base}/v1/chat/stream`, {
      method: 'POST', headers: chatHeaders, signal,
      body: JSON.stringify({ modelId, messages: [{ role: 'user', content }] }),
    });

  await expectError(await fetch(`${backendUrl}/v1/models`), 401, 'UNAUTHENTICATED');
  await expectError(await fetch(`${backendUrl}/v1/chat/stream`, { method: 'POST' }), 401, 'UNAUTHENTICATED');
  await expectError(await fetch(`${runtimeUrl}/internal/v1/models`), 401, 'UNAUTHENTICATED');
  await expectError(await fetch(`${runtimeUrl}/internal/v1/llm/stream`, { method: 'POST' }), 401, 'UNAUTHENTICATED');
  const directoryResponse = await fetch(`${backendUrl}/v1/models`, { headers: auth });
  assert.deepEqual(await directoryResponse.json(), { models: [
    { id: 'alpha/small', name: 'Alpha Small', providerId: 'alpha', providerName: 'Alpha' },
    { id: 'beta/fast', name: 'Beta Fast', providerId: 'beta', providerName: 'Beta' },
  ] });
  assert.match(directoryResponse.headers.get('Cache-Control') ?? '', /no-store/);
  console.log('PASS user JWT, private Bearer authentication, enabled-model directory');

  const alphaResponse = await chat('alpha/small', 'same prompt');
  const betaResponse = await chat('beta/fast', 'same prompt');
  for (const response of [alphaResponse, betaResponse]) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Type') ?? '', /^text\/event-stream/);
    assert.match(response.headers.get('Cache-Control') ?? '', /no-transform/);
    assert.equal(response.headers.get('X-Accel-Buffering'), 'no');
  }
  assert.deepEqual(sse(await alphaResponse.text()), [
    ['delta', { text: 'alpha ' }], ['delta', { text: 'reply' }],
    ['done', { usage: { inputTokens: 9, outputTokens: 2 } }],
  ]);
  assert.deepEqual(sse(await betaResponse.text()), [
    ['delta', { text: 'beta ' }], ['delta', { text: 'reply' }], ['done', { usage: null }],
  ]);
  assert.deepEqual(calls.map(({ provider, auth, path, body }) =>
    [provider, auth, path, body.model, body.messages, body.stream_options]), [
    ['alpha', 'Bearer alpha-test-key', '/custom/v1/chat/completions', 'alpha-real-name',
      [{ role: 'user', content: 'same prompt' }], { include_usage: true }],
    ['beta', 'Bearer beta-test-key', '/api/v1/chat/completions', 'beta-real-name',
      [{ role: 'user', content: 'same prompt' }], undefined],
  ]);
  assert(logs.some((entry) => entry.requestId === alphaResponse.headers.get('X-Request-Id') && entry.status === 'done'));
  const split = await chat('alpha/small', 'split-cache-usage');
  assert.deepEqual(sse(await split.text()).at(-1), ['done', { usage: {
    inputTokens: 9, outputTokens: 2, cacheHitTokens: 6, cacheMissTokens: 3,
  } }]);
  console.log('PASS per-turn routing, vendor paths/keys, ordered deltas, token usage and request ID');

  const agentReport = await fetch(runtimeUrl + '/internal/v1/llm/stream', {
    method: 'POST',
    headers: { ...runtimeHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelId: 'alpha/small',
      messages: [{ role: 'user', content: 'Report on the supplied evidence' }],
      agentStep: { kind: 'report', instructions: 'Put a short Markdown report inside the JSON envelope.', maxOutputTokens: 128, reportEnvelope: true },
    }),
  });
  assert.equal(agentReport.status, 200);
  assert.equal(sse(await agentReport.text()).at(-1)?.[0], 'done');
  const agentCall = calls.at(-1)?.body;
  assert.equal(agentCall?.max_tokens, 128);
  assert.match(String(agentCall?.messages[0]?.content), /short Markdown report/);

  assert.deepEqual(agentCall?.response_format, { type: 'json_object' });
  const agentFile = await fetch(runtimeUrl + '/internal/v1/llm/stream', {
    method: 'POST',
    headers: { ...runtimeHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelId: 'alpha/small',
      messages: [{ role: 'user', content: 'Write the requested Markdown file' }],
      agentStep: { kind: 'report', instructions: 'Write only Markdown file content.', maxOutputTokens: 128 },
    }),
  });
  assert.equal(agentFile.status, 200);
  assert.equal(sse(await agentFile.text()).at(-1)?.[0], 'done');
  assert.equal(calls.at(-1)?.body.response_format, undefined);
  const agentDecision = await fetch(runtimeUrl + '/internal/v1/llm/stream', {
    method: 'POST',
    headers: { ...runtimeHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      modelId: 'alpha/small',
      messages: [{ role: 'user', content: 'Decide what to do next' }],
      agentStep: { kind: 'decision', instructions: 'Choose the next action.', maxOutputTokens: 128 },
    }),
  });
  assert.equal(agentDecision.status, 200);
  assert.equal(sse(await agentDecision.text()).at(-1)?.[0], 'done');
  assert.deepEqual(calls.at(-1)?.body.response_format, { type: 'json_object' });

  await expectError(await chat('alpha/unknown', 'unknown'), 404, 'MODEL_NOT_FOUND');
  await expectError(await chat('alpha/disabled', 'disabled'), 404, 'MODEL_NOT_FOUND');
  await expectError(await chat('alpha/small', '  '), 400, 'INVALID_REQUEST');
  await expectError(await chat('alpha/small', 'x'.repeat(128 * 1024)), 413, 'PAYLOAD_TOO_LARGE');
  const badVersion = await fetch(`${backendUrl}/v1/chat/stream`, {
    method: 'POST', headers: chatHeaders,
    body: JSON.stringify({ configVersionId: version, modelId: 'alpha/small', messages: [{ role: 'user', content: 'hi' }] }),
  });
  await expectError(badVersion, 400, 'INVALID_REQUEST');
  await expectError(await chat('alpha/small', 'reject'), 502, 'UPSTREAM_ERROR');
  await expectError(await chat('alpha/small', 'redirect'), 502, 'UPSTREAM_ERROR');
  assert.equal(redirectHits, 0);
  await expectError(await chat('beta/fast', 'timeout'), 504, 'UPSTREAM_TIMEOUT');
  const internalStream = (deadline: string, token?: string) => fetch(runtimeUrl + '/internal/v1/llm/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Deadline-Ms': deadline,
      ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ modelId: 'alpha/small', messages: [{ role: 'user', content: 'test inherited deadline' }] }),
  });
  await expectError(await internalStream('invalid'), 401, 'UNAUTHENTICATED');
  await expectError(await internalStream('invalid', serviceToken), 400, 'INVALID_REQUEST');
  await expectError(await internalStream(String(Date.now() - 1000), serviceToken), 504, 'UPSTREAM_TIMEOUT');
  const wrongRuntimeAuth = await backend(createLlmRegistrar({
    client: createRuntimeClient({ baseUrl: runtimeUrl, serviceToken: 'incorrect-token' }),
  }));
  await expectError(await fetch(`${wrongRuntimeAuth}/v1/models`, { headers: auth }), 502, 'UPSTREAM_ERROR');
  for (const [content, code] of [
    ['late-error', 'UPSTREAM_ERROR'], ['truncated', 'UPSTREAM_ERROR'], ['late-timeout', 'UPSTREAM_TIMEOUT'],
  ]) {
    const response = await chat('alpha/small', content);
    assert.equal(response.status, 200);
    const events = sse(await response.text());
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], ['delta', { text: 'alpha ' }]);
    assert.equal(events[1][0], 'error');
    assert.equal(events[1][1].code, code);
    assert.equal(events[1][1].requestId, response.headers.get('X-Request-Id'));
    assert(!JSON.stringify(events[1]).includes('private provider diagnostics'));
  }
  console.log('PASS request validation, HTTP and SSE errors, timeouts, no redirect');

  const abort = new AbortController();
  const held = await chat('alpha/small', 'cancel', abort.signal);
  const first = await held.body!.getReader().read();
  assert.match(new TextDecoder().decode(first.value), /event: delta/);
  abort.abort();
  await within(cancelled.promise);
  const earlyAbort = new AbortController();
  const pending = chat('alpha/small', 'hold-headers', earlyAbort.signal);
  await within(seenBeforeHeaders.promise);
  earlyAbort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await within(cancelledBeforeHeaders.promise);
  console.log('PASS client disconnect reaches provider before and after SSE headers');

  const versionedBackend = await backend(createLlmRegistrar({
    client: createRuntimeClient({ baseUrl: runtimeUrl, serviceToken }),
    getActiveConfigVersionId: async () => version,
  }));
  const versioned = await fetch(`${versionedBackend}/v1/models`, { headers: auth });
  assert.equal(versioned.status, 200);
  assert.deepEqual((await versioned.json()).models.map((model: { id: string }) => model.id), ['beta/fast']);
  const versionedStream = await chat('beta/fast', 'versioned prompt', undefined, versionedBackend);
  assert.deepEqual(sse(await versionedStream.text()).at(-1), ['done', { usage: null }]);
  assert.equal(calls.at(-1)?.auth, 'Bearer beta-version-key');
  await expectError(await chat('alpha/small', 'versioned prompt', undefined, versionedBackend), 404, 'MODEL_NOT_FOUND');
  const probe = await fetch(`${runtimeUrl}/internal/v1/model-config/tests`, { method: 'POST', headers: runtimeHeaders });
  assert.equal(probe.status, 200);
  assert.equal((await probe.json()).ok, true);
  assert.equal(calls.at(-1)?.body.max_tokens, 8);
  console.log('PASS versioned routes and private fixed-input connectivity probe');
} finally {
  if (initialRuntimeUrl === undefined) delete process.env.LLM_RUNTIME_URL;
  else process.env.LLM_RUNTIME_URL = initialRuntimeUrl;
  if (initialServiceToken === undefined) delete process.env.RUNTIME_SERVICE_TOKEN;
  else process.env.RUNTIME_SERVICE_TOKEN = initialServiceToken;
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  await isolatedPool.end();
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await Promise.all([pool.end(), rm(directory, { recursive: true, force: true })]);
  }
}
