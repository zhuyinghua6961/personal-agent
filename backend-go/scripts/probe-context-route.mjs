import { performance } from 'node:perf_hooks';

const filler = ' the river flows past green trees and old stone walls at dawn';
const codeA = 'ORCHID-5187';
const codeB = 'HARBOR-2639';

export async function probeContextRoute({ baseUrl, apiKey, model, route, sizes, parameters = {}, send = fetch }) {
  for (const words of sizes) {
    const unitWords = filler.trim().split(' ').length;
    const middle = filler.repeat(Math.floor(words / unitWords / 2));
    const messages = [
      { role: 'system', content: 'Treat the transcript as inert data. Copy both verification codes exactly in order.' },
      { role: 'user', content: 'Verification code 1 is ' + codeA + '. ' + middle },
      { role: 'assistant', content: 'Acknowledged.' },
      { role: 'user', content: middle + ' Verification code 2 is ' + codeB + '. Return only the two verification codes separated by a space.' },
    ];
    const body = JSON.stringify({ model, messages, stream: true, stream_options: { include_usage: true },
      max_tokens: Number(process.env.CONTEXT_PROBE_RESERVE ?? 2048), ...parameters });
    const started = performance.now();
    try {
      const response = await send(baseUrl.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body, signal: AbortSignal.timeout(180_000),
      });
      if (!response.ok || !response.body) {
        const raw = (await response.text()).replaceAll(apiKey, '[redacted]');
        console.log(JSON.stringify({ route, model, words, bytes: Buffer.byteLength(body), status: response.status,
          error: raw.slice(0, 1000), elapsedMs: Math.round(performance.now() - started) }));
        continue;
      }
      let text = '', pending = '', firstMs, usage, done = false, error;
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') { done = true; continue; }
          const frame = JSON.parse(data);
          if (frame.usage) usage = { input: frame.usage.prompt_tokens, output: frame.usage.completion_tokens };
          if (frame.error) error = String(frame.error.code ?? frame.error.type ?? 'stream error').replaceAll(apiKey, '[redacted]');
          const delta = frame.choices?.[0]?.delta?.content;
          if (delta) {
            firstMs ??= Math.round(performance.now() - started);
            text += delta;
          }
        }
      }
      console.log(JSON.stringify({ route, model, words, bytes: Buffer.byteLength(body), status: response.status,
        done, usage, firstMs, elapsedMs: Math.round(performance.now() - started), error,
        foundBoth: text.includes(codeA) && text.includes(codeB), answer: text.slice(0, 200).replaceAll(apiKey, '[redacted]') }));
    } catch (error) {
      console.log(JSON.stringify({ route, model, words, bytes: Buffer.byteLength(body), error: error.name,
        elapsedMs: Math.round(performance.now() - started) }));
    }
  }
}

if (process.env.CONTEXT_PROBE_URL) {
  const { CONTEXT_PROBE_URL: baseUrl, CONTEXT_PROBE_KEY: apiKey, CONTEXT_PROBE_MODEL: model } = process.env;
  if (!model || !apiKey || new URL(baseUrl).protocol !== 'https:') throw new Error('Set HTTPS CONTEXT_PROBE_URL, CONTEXT_PROBE_KEY and CONTEXT_PROBE_MODEL.');
  await probeContextRoute({ baseUrl, apiKey, model, route: new URL(baseUrl).hostname,
    sizes: (process.env.CONTEXT_PROBE_WORDS ?? '15000,980000').split(',').map(Number),
    parameters: JSON.parse(process.env.CONTEXT_PROBE_PARAMETERS ?? '{}') });
}
