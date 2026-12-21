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
  resolvePrompts: async () => ({ 'system.txt': 'System', 'context-summary.txt': 'Summary', 'intent.txt': 'Return a JSON intent.' }),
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
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.response_format.json_schema.name, 'intent');
  assert.equal(body.response_format.json_schema.strict, true);
  assert.equal(body.response_format.json_schema.schema.properties.attachment.type, 'boolean');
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
assert.deepEqual(await call('search', { query: '文'.repeat(128) }), { returnedCount: 0, sources: [] });
verify = async () => Response.json({ error: { code: 'rate_limit_error', message: fixtureKey } }, { status: 429 });
assert.deepEqual(await call('search', { query: 'sample', count: 50 }), { errorCode: 'BUILTIN_RATE_LIMITED' });
const summary = '文'.repeat(2200) + '结尾';
const snippet = '字'.repeat(700) + '补充';
verify = async () => Response.json({ results: [
  { title: 'title', url: 'https://example.com', summary, snippet: 'prefer summary', content: 'ignored page' },
  { title: 'fallback', url: 'https://example.org', summary: ' ', snippet },
] });
const search = await call('search', { query: 'sample' });
assert.equal(search.returnedCount, 2);
assert.deepEqual(search.sources, [
  { title: 'title', url: 'https://example.com/', text: summary },
  { title: 'fallback', url: 'https://example.org/', text: snippet },
]);

const url = 'https://8.8.8.8/';
const page = '# Markdown\n' + '正文内容。\n'.repeat(2500) + '页面结尾';
verify = async (request) => {
  assert.equal(request.url, deepSeekOrigin + '/v1/tools/fetch');
  assert.deepEqual(await request.json(), { url });
  return Response.json({ title: 'Page', content: page });
};
assert.deepEqual(await call('fetch', { url }), { sources: [{ title: 'Page', url, text: page }] });
verify = async () => Response.json({ title: 'Only a title', content: ' ' });
assert.deepEqual(await call('fetch', { url }),
  { sources: [{ title: 'Only a title', url, text: '' }], errorCode: 'BUILTIN_EMPTY_PAGE' });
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

console.log('PASS fixed official endpoints, auth, rotation, multipart OCR, keepalive, complete web text, validation, empty search, rate limit, fetch failure, overflow and caller cancellation.');

const asr = async (audio: Buffer, signal?: AbortSignal, authorized = true) => {
  const response = await app.request('http://localhost/internal/v1/builtin-tools/asr', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', ...(authorized && { Authorization: 'Bearer ' + token }) },
    body: new Uint8Array(audio), signal,
  });
  assert.equal(response.status, authorized ? 200 : 401);
  return response.json();
};

const speech = await readFile(new URL('../../backend-go/internal/backend/builtin_asr_sample.wav', import.meta.url));
const wav = (length: number, rate: number, channels: number) => {
  const audio = Buffer.alloc(length);
  audio.write('RIFF', 0); audio.writeUInt32LE(length - 8, 4);
  audio.write('WAVEfmt ', 8); audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20); audio.writeUInt16LE(channels, 22);
  audio.writeUInt32LE(rate, 24); audio.writeUInt32LE(rate * 2 * channels, 28);
  audio.writeUInt16LE(2 * channels, 32); audio.writeUInt16LE(16, 34);
  audio.write('data', 36); audio.writeUInt32LE(length - 44, 40);
  return audio;
};

function opus(seconds: number) {
  const pages: Buffer[] = [];
  function page(flags: number, granule: number, packets: Buffer[]) {
    const header = Buffer.alloc(27 + packets.length);
    header.write('OggS'); header[5] = flags;
    header.writeBigInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(7, 14);
    header.writeUInt32LE(pages.length, 18);
    header[26] = packets.length;
    packets.forEach((packet, index) => { header[27 + index] = packet.length; });
    const data = Buffer.concat([header, ...packets]);
    let crc = 0;
    for (const byte of data) {
      crc ^= byte << 24;
      for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0);
    }
    data.writeUInt32LE(crc >>> 0, 22);
    pages.push(data);
  }
  const head = Buffer.alloc(19);
  head.write('OpusHead'); head[8] = 1; head[9] = 1;
  const tags = Buffer.alloc(16);
  tags.write('OpusTags');
  page(2, 0, [head]);
  page(0, 0, [tags]);
  const silence = Buffer.from([0xf8, 0xff, 0xfe]);
  for (let second = 1; second <= seconds; second++) {
    page(second === seconds ? 4 : 0, second * 48_000, Array.from({ length: 50 }, () => silence));
  }
  return Buffer.concat(pages);
}

const beforeASR = count;
await asr(speech, undefined, false);
assert.deepEqual(await asr(Buffer.from('bad audio')), { errorCode: 'BUILTIN_INVALID_REQUEST' });
assert.deepEqual(await asr(Buffer.alloc((8 << 20) + 1)), { errorCode: 'ASR_FILE_TOO_LARGE' });
assert.deepEqual(await asr(wav(44 + 120 * 32_000 + 2, 16_000, 1)), { errorCode: 'ASR_DURATION_LIMIT' });
assert.deepEqual(await asr(opus(121)), { errorCode: 'ASR_DURATION_LIMIT' });
const corrupt = opus(1);
corrupt[corrupt.length - 1] ^= 1;
assert.deepEqual(await asr(corrupt), { errorCode: 'BUILTIN_INVALID_REQUEST' });
assert.equal(count, beforeASR);

for (const [audio, type, filename] of [
  [speech, 'audio/wav', 'recording.wav'],
  [wav(8 << 20, 48_000, 2), 'audio/wav', 'recording.wav'],
  [wav(44 + 120 * 32_000, 16_000, 1), 'audio/wav', 'recording.wav'],
  [opus(120), 'audio/ogg', 'recording.ogg'],
] as const) {
  verify = async (request) => {
    assert.equal(request.url, deepSeekOrigin + '/v1/tools/asr');
    const form = await request.formData();
    assert.deepEqual([...form.keys()], ['file']);
    const file = form.get('file') as File;
    assert.equal(file.type, type);
    assert.equal(file.name, filename);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), audio);
    return Response.json({ request_id: 'asr-test', text: ' 上海天气 ', duration_ms: 800 });
  };
  assert.deepEqual(await asr(audio), { requestId: 'asr-test', text: '上海天气', durationMs: 800 });
}

for (const [status, code] of [[400, 'BUILTIN_INVALID_REQUEST'], [408, 'BUILTIN_TIMEOUT'], [413, 'ASR_FILE_TOO_LARGE'],
  [429, 'BUILTIN_RATE_LIMITED'], [503, 'BUILTIN_UNAVAILABLE'], [504, 'BUILTIN_TIMEOUT']] as const) {
  verify = async () => new Response(null, { status });
  assert.deepEqual(await asr(speech), { errorCode: code });
}
verify = async () => Response.json({ request_id: 'asr-test', text: ' ', duration_ms: 800 });
assert.deepEqual(await asr(speech), { requestId: 'asr-test', errorCode: 'ASR_EMPTY' });
verify = async () => Response.json({ request_id: 'asr-test', duration_ms: 800 });
assert.deepEqual(await asr(speech), { errorCode: 'BUILTIN_INVALID_RESPONSE' });

const asrAbort = new AbortController();
let upstreamCanceled = false;
verify = async (request) => new Promise<Response>((_, reject) => {
  request.signal.addEventListener('abort', () => {
    upstreamCanceled = true;
    reject(request.signal.reason);
  }, { once: true });
  asrAbort.abort();
});
assert.deepEqual(await asr(speech, asrAbort.signal), { errorCode: 'BUILTIN_UPSTREAM_ERROR' });
assert.equal(upstreamCanceled, true);
console.log('PASS ASR binary validation, PCM WAV and Ogg Opus, exact size and duration limits, upstream multipart and metadata, error mapping, and cancellation.');
