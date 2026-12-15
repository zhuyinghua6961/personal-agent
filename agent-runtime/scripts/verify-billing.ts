import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createRuntimeApp } from '../src/app.js';
import { openBillingMeter } from '../src/billing-meter.js';
import { timeouts } from '../src/timeouts.js';

const id = '93182304-92fd-4ab7-9eb9-5cfcf64161d1';
const token = 'separate-fixture-billing-token-000000';
const route = { modelVersion: id, modelId: 'mock/chat', providerId: 'mock', upstreamModel: 'chat' };
const event = { status: 'completed' as const, final: true, inputTokens: 93, cacheHitTokens: 20, outputTokens: 38 };

async function verifyStreamCacheUsage() {
  const totals = { prompt_tokens: 17604, completion_tokens: 7249, total_tokens: 24853 };
  const lucoo = 'https://api.lucoo.net';
  const cases = [
    { name: 'Lucoo omits zero hits', origin: lucoo, usage: [totals], hit: 0 },
    { name: 'explicit zero', origin: lucoo, usage: [{ ...totals, prompt_cache_hit_tokens: 0 }], hit: 0 },
    { name: 'Lucoo hits in a separate frame', origin: lucoo, usage: [
      { prompt_tokens_details: { cached_tokens: 104 } }, totals,
    ], hit: 104 },
    { name: 'Lucoo gateway top-level counter', origin: lucoo, usage: [{ ...totals, cached_tokens: 104 }], hit: 104 },
    { name: 'Lucoo invalid explicit counter', origin: lucoo,
      usage: [{ ...totals, prompt_cache_hit_tokens: 20000 }], hit: undefined },
    { name: 'Lucoo reports cache writes', origin: lucoo,
      usage: [{ ...totals, prompt_tokens_details: { cache_write_tokens: 8 } }], hit: undefined, write: 8 },
    { name: 'Lucoo reports some misses but no hit count', origin: lucoo,
      usage: [{ ...totals, prompt_cache_miss_tokens: 10000 }], hit: undefined },
    { name: 'another gateway omits the counter', origin: 'https://gateway.example', usage: [totals], hit: undefined },
    { name: 'another Lucoo model omits the counter', origin: lucoo,
      upstreamModel: 'another-model', usage: [totals], hit: undefined },
    { name: 'all input explicitly missed', origin: 'https://gateway.example',
      usage: [{ ...totals, prompt_cache_miss_tokens: 17604 }], hit: 0 },
  ];
  for (const sample of cases) {
    const reports: unknown[] = [];
    const upstreamModel = sample.upstreamModel ?? 'deepseek-v4.1-flash';
    const responseFrames = [
      { choices: [{ index: 0, delta: { content: 'Fixture answer' } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ...sample.usage.map(usage => ({ choices: [], usage })),
    ];
    const app = createRuntimeApp({
      serviceToken: token,
      resolveConfigVersion: async () => ({ providers: [{
        id: 'mock', name: 'Mock', baseUrl: sample.origin + '/v1', apiKey: 'fixture-key', protocol: 'openai-compatible',
        models: [{ id: 'chat', name: 'Chat', enabled: true, upstreamModel }],
      }] }),
      outbound: {
        validateBaseUrl: value => new URL(value),
        fetchFor: () => async () => new Response(
          responseFrames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n',
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
      },
      billing: { start: async () => report => { reports.push(report); } },
    });
    const response = await app.request('/internal/v1/llm/stream', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: route.modelId, configVersionId: id, billingPurpose: 'metered', billingAttempt: id,
        messages: [{ role: 'user', content: 'Fixture request' }],
      }),
    });
    assert.equal(response.status, 200, sample.name);
    assert.match(await response.text(), /event: done/, sample.name);
    assert.deepEqual(JSON.parse(JSON.stringify(reports)), [{
      status: 'completed', final: true, inputTokens: 17604, outputTokens: 7249,
      ...(sample.hit === undefined ? {} : { cacheHitTokens: sample.hit }),
      ...(sample.write === undefined ? {} : { cacheWriteTokens: sample.write }),
    }], sample.name);
  }
  console.log('PASS Runtime reports complete cache usage without guessing for other gateways');
}

if (process.argv[2] === '--spool-child') {
  const [, , , origin, path, stage] = process.argv;
  const spool = openBillingMeter({ BILLING_METERING_TOKEN: token, BILLING_METERING_SPOOL: path }, new URL(origin))!;
  if (stage === 'record') {
    const done = await spool.start(id, route, Date.now() + timeouts.LLM_CALL_TIMEOUT_SECONDS, new AbortController().signal);
    done(event);
  }
  setInterval(() => {}, timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS);
} else {
  await verifyStreamCacheUsage();
  const dir = await mkdtemp(join(tmpdir(), 'billing-spool-'));
  let starts = 0;
  let attempts = 0;
  let accepting = false;
  const events: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, 'Bearer ' + token);
      const body = JSON.parse(await Array.fromAsync(request).then((parts) => Buffer.concat(parts).toString()));
      if (request.method === 'POST') {
        assert.equal(request.url, '/internal/v1/billing/attempts/' + id + '/start');
        assert.deepEqual(body, route);
        starts++;
        response.end(JSON.stringify({ startBy: new Date(Date.now() + timeouts.LLM_CALL_TIMEOUT_SECONDS) }));
        return;
      }
      assert.equal(request.method, 'PUT');
      assert.equal(request.url, '/internal/v1/billing/attempts/' + id + '/usage');
      attempts++;
      events.push(body);
      response.writeHead(accepting ? 204 : 503).end();
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const bind = server.address();
  assert.ok(bind && typeof bind === 'object');
  const origin = 'http://127.0.0.1:' + bind.port;
  const path = join(dir, 'usage.sqlite');
  const children: ChildProcess[] = [];
  let runtimeLogs = '';
  function launch(stage: string) {
    const processFile = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, ['--import', 'tsx', processFile, '--spool-child', origin, path, stage], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr?.on('data', (chunk) => { runtimeLogs += String(chunk); });
    children.push(child);
    return child;
  }
  async function waitFor(check: () => boolean) {
    const now = Date.now();
    while (!check() && Date.now() - now < 2 * timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS + 5_000) await sleep(25);
    assert.ok(check(), 'expected usage transmission');
  }
  async function kill(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  }
  try {
    const writer = launch('record');
    await waitFor(() => attempts > 0);
    await kill(writer);
    const db = new DatabaseSync(path);
    db.prepare('UPDATE deliveries SET created=?,retry_at=0 WHERE id=?').run(Date.now() - 61_000, id);
    db.close();
    accepting = true;
    launch('replay');
    await waitFor(() => attempts > 1 && runtimeLogs.includes('"event":"billing_spool_backlog"'));
    assert.equal(starts, 1);
    assert.deepEqual(events, [event, event]);
    console.log('Billing usage survived Runtime termination, alerted on the overdue queue, and replayed the same attempt.');
  } finally {
    await Promise.all(children.map(kill));
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}
