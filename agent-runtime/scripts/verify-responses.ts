import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { getRequestListener } from '@hono/node-server';
import { createRuntimeApp, type RuntimeLog } from '../src/app.js';
import { compileModelCatalog } from '../src/config.js';
import { modelBudget } from '../src/model-budget.js';
import { thinkingParameters } from '../src/thinking.js';
import { createOutboundPolicy } from '../src/outbound.js';

const key = 'responses-test-secret';
const publicSummary = 'Public summary.\n\n' + '这是供应商提供的公开推理摘要。'.repeat(44) + '核对完成。';
const calls: { url: string | undefined; body: Record<string, unknown> }[] = [];
const logs: RuntimeLog[] = [];
const cancelled = Promise.withResolvers<void>();
const mock = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ url: request.url, body });
  if (request.url === '/regional/api/v1/chat/completions') {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 17, completion_tokens: 0 },
    }));
    return;
  }
  if (request.headers.authorization !== 'Bearer ' + key) {
    response.writeHead(401).end(JSON.stringify({ error: { message: 'private upstream diagnostic' } }));
    return;
  }
  const input = body.input.at(-1).content;
  const result = (text: string) => ({
    status: 'completed', usage: { input_tokens: 17, output_tokens: 9 },
    output: [{ type: 'reasoning', summary: [] }, {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
    }],
  });
  const summaryFixture = '{"goals":[],"constraints":[],"facts":[],"decisions":[],"todos":[]}';
  if (!body.stream) {
    const text = Array.isArray(input) ? '{"text":"OCR sample"}'
      : body.instructions === 'Summary prompt' ? summaryFixture
      : body.instructions?.startsWith('Intent prompt') ? '{"web":"none","attachment":true,"clarify":false,"links":[],"topic":""}'
      : body.instructions ? body.instructions + ' reply' : 'OK';
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result(text)));
    return;
  }

  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type: string, fields: object = {}) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  if (input === 'normal') {
    send('response.reasoning_text.delta', { delta: 'private reasoning' });
    send('response.reasoning_summary_text.done', { text: 'private upstream diagnostic ' + key });
    send('response.reasoning_summary_text.done', { text: publicSummary });
  }
  if (input === 'decide') {
    const decision = '{"kind":"respond"}';
    send('response.output_text.delta', { delta: decision });
    send('response.completed', { response: result(decision) });
    response.end('data: [DONE]\n\n');
    return;
  }
  send('response.output_text.delta', { delta: 'First' });
  if (input === 'cancel' || input === 'timeout') {
    if (input === 'cancel') response.on('close', () => cancelled.resolve());
    return;
  }

  if (input === 'failed' || input === 'incomplete') {
    send('response.' + input, { response: { status: input, error: { message: 'private upstream diagnostic' } } });
  } else if (input === 'normal') {
    send('response.output_text.delta', { delta: ' second' });
    send('response.in_progress', { response: { usage: { input_tokens_details: { cached_tokens: 12 } } } });
    send('response.completed', { response: result('First second') });
  }
  response.end('data: [DONE]\n\n');
});
mock.listen(0, '127.0.0.1');
await once(mock, 'listening');
const origin = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;
const outbound = createOutboundPolicy([origin]);
const config = {
  providers: [{
    id: 'responses', name: 'Responses', protocol: 'openai-responses', apiKey: key, webTools: 'openai', baseUrl: origin + '/regional/api/v1/',
    models: [
      { id: 'plain', enabled: true, upstreamModel: 'plain-model', name: 'Plain', ocrPriority: 1, intentPriority: 1 },
      { id: 'manual', enabled: true, upstreamModel: 'deepseek-v4.1-flash', name: 'Manual',
        reasoningEfforts: ['low', 'high'], defaultOutputReserve: 100_000, contextWindow: 1_000_000 },
      { id: 'reasoning', enabled: true, upstreamModel: 'reasoning-model', name: 'Reasoning', webTools: true, intentPriority: 2,
        thinking: { protocol: 'deepseek', modes: ['enabled'], efforts: ['max'], defaultEffort: 'max' },
        reasoning: { efforts: ['low', 'none'], summary: true } },
    ],
  }],
};
const compatible = {
  id: 'compatible', name: 'Compatible', protocol: 'openai-compatible', baseUrl: origin + '/regional/api/v1/',
  apiKey: key, models: [{ id: 'plain', name: 'Plain', upstreamModel: 'plain-model', enabled: true }],
};
const lucoo = {
  id: 'lucoo', name: 'Lucoo', protocol: 'openai-compatible', baseUrl: 'https://api.lucoo.net/v1',
  apiKey: 'fixture-key', models: [
    { id: 'chat', name: 'DeepSeek V4.1 Flash', upstreamModel: 'deepseek-v4.1-flash', enabled: true },
  ],
};
const lucooModel = compileModelCatalog({ providers: [lucoo] }, outbound).get('lucoo/chat');
assert.deepEqual(lucooModel?.summary.thinking?.efforts, ['low', 'high', 'max']);
assert.deepEqual(thinkingParameters(lucooModel!, 'default', 'max'), { chat: { reasoning_effort: 'max' } });
const otherProvider = { ...lucoo, baseUrl: 'https://example.com/v1' };
assert.equal(compileModelCatalog({ providers: [otherProvider] }, outbound).get('lucoo/chat')?.summary.thinking, undefined);
const declared = { ...lucoo, models: [{ ...lucoo.models[0], reasoning: { efforts: ['high'] } }] };
assert.deepEqual(compileModelCatalog({ providers: [declared] }, outbound).get('lucoo/chat')?.summary.thinking?.efforts, ['high']);

const yamlCatalog = compileModelCatalog({ providers: [...config.providers, lucoo, compatible] }, outbound);
const budget = { upstreamModel: 'unknown', defaultOutputReserve: 100_000 };
assert.equal(modelBudget(budget, otherProvider).outputReserve, 2048);
assert.equal(modelBudget({ ...budget, upstreamModel: 'gpt-4o' }, otherProvider).outputReserve, 16_384);
assert.equal(modelBudget({ ...budget, contextWindow: 1_000_000, outputReserve: 4096 }, otherProvider).outputReserve, 4096);
assert.equal(lucooModel?.budget.outputReserve, 2048);
assert.deepEqual(yamlCatalog.get('responses/manual')?.summary.thinking?.efforts, ['low', 'high']);
const serviceToken = 'runtime-verification';
const promptVersion = 'a'.repeat(64);
const releaseReport = Promise.withResolvers<void>();
const reportStarted = Promise.withResolvers<void>();
const app = createRuntimeApp({
  serviceToken, yamlCatalog, outbound, timeoutMs: 1500,
  async reportModelCall(call) {
    if (call.purpose === 'answer' && call.status === 'completed') {
      reportStarted.resolve();
      await releaseReport.promise;
    }
  },
  resolvePrompts: async () => ({
    'system.txt': 'System prompt',
    'conversation-title.txt': 'Title prompt',
    'context-summary.txt': 'Summary prompt',
    'intent.txt': 'Intent prompt',
    'ocr.txt': 'OCR prompt',
  }),
  registerModelConfigRoutes(routes, { probeModel }) {
    routes.post('/probe', async (c) => {
      const wrongKey = c.req.query('wrong') === 'true';
      const model = yamlCatalog.get('responses/plain')!;
      return c.json(await probeModel(wrongKey ? { ...model, provider: { ...model.provider, apiKey: 'wrong' } } : model, c.req.raw.signal));
    });
  },
  log: (entry) => logs.push(entry),
});
const server = createServer(getRequestListener(app.fetch)).listen(0, '127.0.0.1');
await once(server, 'listening');
const runtime = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/v1`;
const post = (path: string, body: object = {}, signal?: AbortSignal) => fetch(runtime + path, {
  method: 'POST', signal,
  headers: { Authorization: 'Bearer ' + serviceToken, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const session = { promptVersion, modelId: 'responses/plain' };
const conversation = (content: string, signal?: AbortSignal) => post('/llm/stream', {
  ...session, messages: [{ role: 'user', content }],
}, signal);

try {
  const lucooBudget = await (await post('/llm/context', { ...session, modelId: 'lucoo/chat' })).json();
  assert.equal(lucooBudget.webEvidenceThinkingEffort, 'low');
  const responsesBudget = await (await post('/llm/context', session)).json();
  assert.equal(responsesBudget.webEvidenceThinkingEffort, undefined);
  const probe = await (await post('/probe')).json();
  assert.equal(probe.ok, true);
  assert.ok(probe.latencyMs >= 0);
  const denied = await (await post('/probe?wrong=true')).json();
  assert.equal(denied.errorCode, 'MODEL_CREDENTIAL_REJECTED');
  assert.doesNotMatch(JSON.stringify(denied), /private upstream diagnostic/);
  for (const [path, input, output] of [
    ['title', { defaultPromptVersion: promptVersion, content: 'conversation' }, { title: 'Title prompt reply' }],
    ['summary', { content: 'transcript', maxOutputTokens: 256 }, { summary: '{"goals":[],"constraints":[],"facts":[],"decisions":[],"todos":[]}' }],
    ['intent', { question: 'Read this', hasAttachments: true, webAllowed: true, linkCandidates: [], date: '2026-12-04' },
      { text: '{"web":"none","attachment":true,"clarify":false,"links":[],"topic":""}' }],
    ['ocr', { image: 'YWJj', mediaType: 'image/png' }, { text: 'OCR sample' }],
  ] as const) {
    const response = await post('/llm/' + path, { ...session, ...input });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), output);
  }
  assert.deepEqual(calls.at(-1)?.body.input, [{
    role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,YWJj', detail: 'auto' }],
  }]);
  assert(calls.every(({ body, url }) =>
    url === '/regional/api/v1/responses' && body.store === false && body.reasoning === undefined && !body.stream));
  const intent = await post('/llm/intent', {
    ...session, modelId: 'responses/reasoning', question: 'Read this',
    hasAttachments: true, webAllowed: true, linkCandidates: [], date: '2026-12-04',
  });
  assert.equal(intent.status, 200);
  assert.deepEqual(calls.at(-1)?.body.reasoning, { effort: 'none' });
  const recall = await post('/llm/intent', {
    ...session, modelId: 'responses/reasoning', question: 'What was in the earliest PDF?',
    hasAttachments: true, webAllowed: false, linkCandidates: [], date: '2026-12-04',
    attachments: [{ id: 1, name: 'earliest.pdf', kind: 'pdf', pages: 3 }],
    sessionFiles: [{ id: 1, ordinal: 1, named: true, recent: false, match: 'Text sample' }],
    sessionMessages: [{ id: 1, role: 'user', text: 'Earlier message' }],
    sessionSummary: 'Compressed transcript', sessionRefined: true,
  });
  assert.equal(recall.status, 200);
  const recallCall = calls.at(-1)?.body;
  assert.match(String(recallCall?.instructions), /attachmentIds and messageIds/);
  assert.match(JSON.stringify(recallCall?.input), /earliest.pdf.*|Earlier message/);
  assert.equal((await post('/llm/summary', { ...session, content: 'transcript', maxOutputTokens: 15 })).status, 400);
  const emptySummary = await post('/llm/summary', { ...session, modelId: 'compatible/plain', content: 'transcript', maxOutputTokens: 256 });
  assert.equal(emptySummary.status, 502);
  assert.equal((await emptySummary.json()).error.code, 'MODEL_OUTPUT_INVALID');
  assert(logs.some((entry) => entry.requestId === emptySummary.headers.get('X-Request-Id') &&
    entry.stage === 'summary' && entry.status === 'error'));

  const messages = [
    { role: 'user', content: 'First user message' },
    { role: 'assistant', content: 'First assistant answer' },
    { role: 'user', content: 'normal' },
  ];
  const countBeforeRejected = calls.length;
  assert.equal((await post('/llm/stream', { ...session, messages, thinkingEffort: 'low' })).status, 400);
  assert.equal((await post('/llm/stream', { ...session, modelId: 'responses/reasoning', messages, thinkingEffort: 'max' })).status, 400);
  assert.equal(calls.length, countBeforeRejected);
  const projectInstructions = 'Use the currency specified by the project owner.';
  const stream = await post('/llm/stream', { ...session, modelId: 'responses/reasoning', messages,
    thinkingMode: 'enabled', thinkingEffort: 'low', projectInstructions });
  assert.equal(stream.status, 200);
  await reportStarted.promise;
  const frames = await Promise.race([stream.text(), once(AbortSignal.timeout(1000), 'abort').then(() => {
    assert.fail('Answer completion waited for model call delivery');
  })]);
  releaseReport.resolve();
  assert.ok(frames.includes(`event: reasoning\ndata: ${JSON.stringify({ summary: publicSummary })}\n\n`),
    'The public reasoning event must retain the complete multiline summary');
  assert.match(frames, /event: delta\ndata: {"text":"First"}[\s\S]*event: delta\ndata: {"text":" second"}/);
  assert.match(frames, /event: done\ndata: {"usage":{"inputTokens":17,"outputTokens":9,"cacheHitTokens":12,"cacheMissTokens":5}}/);
  assert.doesNotMatch(frames, /private reasoning|private upstream diagnostic|responses-test-secret/);
  const body = calls.at(-1)?.body;
  assert.deepEqual(body?.input, messages);
  assert.deepEqual(body?.reasoning, { effort: 'low', summary: 'auto' });
  assert.equal(body?.instructions, 'System prompt\n\n' + projectInstructions);
  assert.equal(body?.previous_response_id, undefined);
  assert.equal(body?.tools, undefined);
  const unavailable = await post('/llm/stream', { ...session, messages, webEnabled: true });
  assert.equal(unavailable.status, 400);
  const search = await post('/llm/stream', { ...session, modelId: 'responses/reasoning', messages, webEnabled: true,
    thinkingMode: 'enabled', thinkingEffort: 'low' });
  assert.equal(search.status, 200);
  assert.match(await search.text(), /event: done/);
  assert.deepEqual(calls.at(-1)?.body.tools, [{ type: 'web_search' }]);
  const manual = await post('/llm/stream', { ...session, modelId: 'responses/manual', messages, thinkingEffort: 'high' });
  assert.equal(manual.status, 200);
  assert.match(await manual.text(), /event: done/);
  assert.deepEqual(calls.at(-1)?.body.reasoning, { effort: 'high' });
  assert.equal(calls.at(-1)?.body.max_output_tokens, 100_000);

  const decisionRequest = {
    ...session,
    messages: [{ role: 'user', content: 'decide' }],
    agentStep: { kind: 'decision', instructions: 'Choose the next action.', maxOutputTokens: 128 },
  };
  const decision = await post('/llm/stream', decisionRequest);
  assert.equal(decision.status, 200);
  assert.match(await decision.text(), /respond/);
  assert.match(String(calls.at(-1)?.body.instructions), /Choose the next action.*Return exactly one JSON object/s);
  assert.equal(calls.at(-1)?.body.max_output_tokens, 128);
  assert.deepEqual(calls.at(-1)?.body.text, { format: { type: 'json_object' } });
  const upstreamCalls = calls.length;
  assert.equal((await post('/llm/stream', { ...decisionRequest, webEnabled: true })).status, 400);
  assert.equal((await post('/llm/stream', {
    ...decisionRequest, agentStep: { ...decisionRequest.agentStep, maxOutputTokens: 1 },
  })).status, 400);
  assert.equal(calls.length, upstreamCalls);

  for (const [trigger, code] of [
    ['failed', 'UPSTREAM_ERROR'], ['incomplete', 'UPSTREAM_ERROR'],
    ['disconnect', 'UPSTREAM_ERROR'], ['timeout', 'UPSTREAM_TIMEOUT'],
  ]) {
    const response = await conversation(trigger);
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /event: delta\ndata: {"text":"First"}/);
    assert.match(text, new RegExp(`event: error\ndata: {"code":"${code}"`));
    assert.doesNotMatch(text, /event: done|private upstream diagnostic/);
  }
  const abort = new AbortController();
  const running = await conversation('cancel', abort.signal);
  assert.match(new TextDecoder().decode((await running.body!.getReader().read()).value), /event: delta/);
  abort.abort();
  await Promise.race([cancelled.promise, once(AbortSignal.timeout(2500), 'abort').then(() => {
    assert.fail('Runtime cancellation did not reach the supplier');
  })]);
  assert(logs.some(({ status }) => status === 'cancelled'));
  console.log('PASS Responses probe, prompts, title, summary, intent, OCR, history, public reasoning, usage, failures, timeout and cancellation');
} finally {
  releaseReport.resolve();
  for (const service of [server, mock]) {
    service.close();
    service.closeAllConnections();
  }
}

await import('./verify-output-contracts.js');
