import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRuntimeApp } from '../src/app.js';
import { deepSeekOrigin } from '../src/builtin-tools.js';
import { compileModelCatalog } from '../src/config.js';
import type { OutboundPolicy } from '../src/outbound.js';

const token = 'builtin-tool-test';
const fixtureKey = 'fixture-secret';
const image = await readFile(new URL('../../backend-go/internal/backend/builtin_ocr_sample.png', import.meta.url));
let key: string | undefined = fixtureKey;
let count = 0;
let verify: (request: Request) => Promise<Response> = async () => { throw new Error('Unexpected upstream call'); };
const outbound: OutboundPolicy = {
  validateBaseUrl: (value) => new URL(value),
  fetchFor(base) {
    assert.equal(base, deepSeekOrigin);
    return async (input, options) => {
      count++;
      const request = new Request(input, options);
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.get('authorization'), 'Bearer ' + key);
      return verify(request);
    };
  },
};
const intentModel = 'lucoo/deepseek-v4.1-flash';
const yamlCatalog = compileModelCatalog({ providers: [{
  id: 'lucoo', name: 'Lucoo', protocol: 'openai-compatible', baseUrl: 'https://api.lucoo.net',
  apiKey: 'configured-model-key',
  models: [{ id: 'deepseek-v4.1-flash', upstreamModel: 'deepseek-v4.1-flash', name: 'Flash', enabled: true, intentPriority: 1 }],
}] }, outbound);
const app = createRuntimeApp({ serviceToken: token, yamlCatalog, outbound, resolveBuiltinKey: async () => key,
  resolvePrompts: async () => ({ 'intent.txt': 'Return a JSON intent.' }),
});
const call = async (kind: string, input: object, authorized = true, signal?: AbortSignal) => {
  const response = await app.request('http://localhost/internal/v1/builtin-tools/' + kind, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorized && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(input), signal,
  });
  assert.equal(response.status, authorized ? 200 : 401);
  const json = await response.text();
  assert.ok(!json.includes(fixtureKey));
  return JSON.parse(json);
};

const upload = { image: image.toString('base64'), mediaType: 'image/png' };
await call('search', { query: 'sample' }, false);
key = undefined;
assert.deepEqual(await call('search', { query: 'sample' }), { errorCode: 'BUILTIN_KEY_REQUIRED' });
key = fixtureKey;
for (const input of [{ query: '  ' }, { query: '文'.repeat(129) }, { query: 'sample', count: 51 }, { query: 'sample', count: 0 }]) {
  assert.deepEqual(await call('search', input), { errorCode: 'BUILTIN_INVALID_REQUEST' });
}
for (const url of ['http://localhost/', 'http://127.0.0.1/', 'http://[::ffff:127.0.0.1]/', 'http://user@8.8.8.8/', 'file:///etc/hosts']) {
  assert.deepEqual(await call('fetch', { url }), { errorCode: 'BUILTIN_URL_INVALID' });
}
assert.equal(count, 0);

const classify = () => app.request('http://localhost/internal/v1/llm/intent', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  body: JSON.stringify({ modelId: intentModel, promptVersion: 'a'.repeat(64), question: 'Hello',
    hasAttachments: false, webAllowed: true, linkCandidates: [], date: '2026-12-04' }),
});
key = undefined;
assert.equal((await classify()).status, 404);
assert.equal(count, 0);
key = fixtureKey;
const classification = '{"web":"none","attachment":false,"clarify":false,"links":[],"topic":""}';
verify = async (request) => {
  assert.equal(request.url, deepSeekOrigin + '/chat/completions');
  const body = await request.json();
  assert.equal(body.model, 'deepseek-v4-flash');
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.reasoning_effort, undefined);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  return Response.json({ choices: [{ index: 0, finish_reason: 'stop',
    message: { role: 'assistant', content: classification },
  }] });
};
const intent = await classify();
assert.equal(intent.status, 200);
assert.deepEqual(await intent.json(), { modelId: 'builtin-deepseek/deepseek-v4-flash', text: classification });

verify = async (request) => {
  assert.equal(request.url, deepSeekOrigin + '/v1/tools/ocr');
  const form = await request.formData();
  assert.deepEqual([...form.keys()].sort(), ['file', 'purpose']);
  const file = form.get('file') as File;
  assert.equal(file.name, 'image.png');
  assert.equal(file.type, 'image/png');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), image);
  assert.equal(form.get('purpose'), 'text_recognition');
  return new Response('\n\n' + JSON.stringify({ page_count: 2, pages: [
    { index: 0, finish_reason: 'stop', text: '<｜ref｜>First<｜/ref｜><｜box｜>[[0,0,100,100]]<｜/box｜>' },
    { index: 1, finish_reason: 'length', text: 'Second partial page' },
  ] }));
};
assert.deepEqual(await call('ocr', upload), { pages: [
  { index: 0, finishReason: 'stop', text: 'First' },
  { index: 1, finishReason: 'length', text: 'Second partial page' },
] });
verify = async () => new Response('\n\n' + JSON.stringify({ error: { code: 'gateway_timeout_error', message: fixtureKey } }));
assert.deepEqual(await call('ocr', upload), { errorCode: 'BUILTIN_TIMEOUT' });

key = fixtureKey + '-rotated';
verify = async (request) => {
  assert.equal(request.url, deepSeekOrigin + '/v1/tools/search');
  assert.deepEqual(await request.json(), { query: '文'.repeat(128), count: 10, need_content: false });
  return Response.json({ results: [] });
};
assert.deepEqual(await call('search', { query: '文'.repeat(128) }), { sources: [] });
verify = async () => Response.json({ error: { code: 'rate_limit_error', message: fixtureKey } }, { status: 429 });
assert.deepEqual(await call('search', { query: 'sample', count: 50 }), { errorCode: 'BUILTIN_RATE_LIMITED' });
verify = async () => Response.json({ results: [{ title: 'title', url: 'https://example.com',
  summary: '文'.repeat(2200), snippet: 'snippet', content: 'ignored page' }] });
const search = await call('search', { query: 'sample' });
assert.deepEqual(search.sources, [{ title: 'title', url: 'https://example.com/', text: '文'.repeat(1800) }]);

const url = 'https://8.8.8.8/';
verify = async (request) => {
  assert.equal(request.url, deepSeekOrigin + '/v1/tools/fetch');
  assert.deepEqual(await request.json(), { url });
  return Response.json({ title: 'Page', content: '# Markdown' });
};
assert.deepEqual(await call('fetch', { url }), { sources: [{ title: 'Page', url, text: '# Markdown' }] });
verify = async () => Response.json({ error: { code: 'page_unavailable' } }, { status: 404 });
assert.deepEqual(await call('fetch', { url }), { errorCode: 'BUILTIN_FETCH_FAILED' });
verify = async () => new Response(' '.repeat(2 * 1024 * 1024 + 1));
assert.deepEqual(await call('fetch', { url }), { errorCode: 'BUILTIN_RESPONSE_LIMIT' });

const cancel = new AbortController();
verify = async (request) => {
  const stream = new ReadableStream<Uint8Array>();
  setTimeout(() => cancel.abort(), 20);
  assert.ok(!request.signal.aborted);
  return new Response(stream);
};
assert.deepEqual(await call('ocr', upload, true, cancel.signal), { errorCode: 'BUILTIN_UPSTREAM_ERROR' });

console.log('PASS fixed official endpoints, auth, rotation, multipart OCR, keepalive, pagination, truncation, validation, empty search, rate limit, fetch failure, overflow and caller cancellation.');
