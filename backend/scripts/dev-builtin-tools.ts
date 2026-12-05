import type { Hono } from 'hono';
import { snapshotPages } from './dev-web-snapshots.js';

export function registerBuiltinToolFixture(app: Hono, fixtureKey: string) {
  const calls: { kind: string; revision: number; input: object }[] = [];
  app.get('/builtin-fixture-calls', (c) => c.req.header('Authorization') === 'Bearer ' + fixtureKey
    ? c.json(calls) : c.notFound());

  app.post('/v1/tools/:kind', async (c) => {
    const kind = c.req.param('kind');
    const authorization = c.req.header('Authorization');
    const revision = authorization === 'Bearer ' + fixtureKey + '-builtin' ? 1
      : authorization === 'Bearer ' + fixtureKey + '-builtin-next' ? 2 : 0;
    const failure = (code: string, status: 200 | 400 | 401 | 404 | 429 | 504) => c.json({
      error: { type: code, code, message: 'Private fixture diagnostic ' + authorization },
    }, status);
    if (!revision) return failure('authentication_error', 401);
    const record = (input: object) => {
      calls.push({ kind, revision, input });
      if (calls.length > 200) calls.shift();
    };
    if (kind === 'ocr') {
      const form = await c.req.formData();
      const file = form.get('file');
      if (Array.from(form.keys()).sort().join(',') !== 'file,purpose' || !(file instanceof File) || !file.size ||
          !file.name.match(/^image\.(png|jpg|gif|webp)$/) || form.get('purpose') !== 'text_recognition') {
        return failure('invalid_request_error', 400);
      }
      record({ mediaType: file.type, purpose: form.get('purpose') });
      const image = Buffer.from(await file.arrayBuffer());
      const isErrorFixture = file.type === 'image/png' && image.length >= 24 &&
        image.readUInt32BE(16) === 640 && image.readUInt32BE(20) === 280;
      const payload = revision === 2 && file.size < 100
        ? { error: { code: 'gateway_timeout_error', message: 'Private OCR diagnostic' } }
        : { page_count: 1, pages: [{ index: 0, text: isErrorFixture ? 'Order import failed\nError code: E-4017'
          : '<｜ref｜>Title<｜/ref｜><｜box｜>[[0,0,100,100]]<｜/box｜>\nHarbor OCR checkpoint',
          finish_reason: 'stop' }] };
      return c.text('\n\n' + JSON.stringify(payload), 200, { 'Content-Type': 'application/json' });
    }
    if (kind === 'asr') {
      const form = await c.req.formData();
      const file = form.get('file');
      if (Array.from(form.keys()).join(',') !== 'file' || !(file instanceof File) ||
          !file.size || !['recording.wav', 'recording.ogg'].includes(file.name)) {
        return failure('invalid_request_error', 400);
      }
      const audio = Buffer.from(await file.arrayBuffer());
      const wav = file.type === 'audio/wav' && audio.subarray(0, 4).toString() === 'RIFF';
      if (!wav && !(file.type === 'audio/ogg' && audio.subarray(0, 4).toString() === 'OggS')) {
        return failure('invalid_request_error', 400);
      }
      record({ mediaType: file.type, size: file.size });
      const testMarker = audio.subarray(44, 48).toString();
      if (wav && testMarker === 'RATE') return failure('rate_limit_error', 429);
      if (wav && testMarker === 'TIME') return failure('gateway_timeout_error', 504);
      return c.json({ request_id: 'asr-fixture', text: testMarker === 'NONE' ? '' : '请整理今天的笔记。', duration_ms: 800 });
    }
    const input = await c.req.json();
    record(input);
    if (kind === 'search') {
      const { query, count, need_content } = input;
      if (typeof query !== 'string' || !query.trim() || [...query].length > 128 || !Number.isInteger(count) ||
          count < 1 || count > 50 || need_content !== false) return failure('invalid_request_error', 400);
      if (query === 'fixture-rate-limit') return failure('rate_limit_error', 429);
      if (query === 'fixture-no-results') return c.json({ results: [] });
      const snapshot = /^snapshot (paper|notice|delayed)$/.exec(query)?.[1];
      if (snapshot) return c.json({ results: [{ title: 'Snapshot ' + snapshot,
        url: 'https://example.com/snapshot/' + snapshot, snippet: '', content: '', summary: 'Saved search summary about the ' + snapshot }] });
      const responses = query.includes('responses');
      return c.json({ results: [{ title: responses ? '模拟联网来源' : '网页搜索来源',
        url: 'https://example.com/' + (responses ? 'responses' : 'search'), snippet: 'Search excerpt',
        summary: 'DeepSeek fixture search evidence', content: '' }] });
    }
    if (kind === 'fetch') {
      const snapshot = /^https:\/\/example\.com\/snapshot\/(paper|notice|delayed)$/.exec(input.url)?.[1];
      if (snapshot) return snapshot === 'delayed' && revision === 1 ? failure('gateway_timeout_error', 504)
        : c.json({ title: 'Snapshot ' + snapshot, content: snapshotPages[snapshot](revision) });
      if (input.url === 'https://example.com/fetch-failed') return failure('page_unavailable', 404);
      return c.json({ title: '链接读取来源', content: '# DeepSeek fixture fetch evidence' });
    }
    return c.notFound();
  });
}
