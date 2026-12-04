import { readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

const system = 'Answer from the supplied conversation and web evidence. Use the latest confirmed corrections. Use null when evidence is insufficient.';
const source = 'https://example.com/harbor-report';
const tasks = Object.freeze({
  project: 'What is the exact project ID?',
  window: 'What is the latest launch window?',
  integration: 'Which approved location and carrier must be used together? Answer as location/carrier.',
  source: 'Which URL supports the corrosion statement?',
  next: 'What is the next open task? Copy the exact task and filename.',
  seal: 'Who signed the pressure-seal approval?',
  cap: 'What is the approved cost cap?',
});
const question = 'Answer in JSON using these exact keys. Use JSON null if insufficient. ' + JSON.stringify(tasks);
const changes = [
  ['Project ID is PA-HBR-371. The approved location is Dock-7. Launch is on Wednesday. Cost cap is USD 12,000.',
    'Carrier must be Meridian. Open task is inspect route.md. The pressure-seal approval has not been received.'],
  ['Correction: launch was moved to Thursday. Approved carrier changed to Polaris. Keep Dock-7 as the location.',
    'Inspection was completed. The next open task is sign dispatch.pdf. Cost cap was corrected to USD 11,500.'],
  ['Final correction: launch was moved to Friday. Polaris and Dock-7 remain approved.',
    'Dispatch signing is complete. The sole next open task is file manifest.csv. Final approved cost cap is USD 11,250.'],
];
const cases = changes.map((facts, index) => ({
  id: index + 1,
  expected: {
    project: 'PA-HBR-371', window: ['Wednesday', 'Thursday', 'Friday'][index],
    integration: ['Dock-7/Meridian', 'Dock-7/Polaris', 'Dock-7/Polaris'][index],
    source, next: ['inspect route.md', 'sign dispatch.pdf', 'file manifest.csv'][index],
    seal: null, cap: ['USD 12,000', 'USD 11,500', 'USD 11,250'][index],
  },
  evidence: {
    project: 'T1.1', window: 'T' + (index + 1) + '.1', integration: ['T1.1', 'T' + (index + 1) + (index ? '.1' : '.2')],
    source: 'T1.2', next: 'T' + (index + 1) + '.2', seal: 'T1.2 (approval missing)',
    cap: 'T' + (index + 1) + (index ? '.2' : '.1'),
  },
  facts: facts.map((text, at) => 'T' + (index + 1) + '.' + (at + 1) + ' ' + text +
    (!index && at === 1 ? ' The fixed web result “Harbor Report” states the coating stopped corrosion. Citation: ' + source : '')),
}));

const user = (content) => ({ role: 'user', content });
const assistant = (content) => ({ role: 'assistant', content });
const parse = (text) => JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ''));
function normalize(value) {
  return typeof value === 'string' ? value.toLowerCase().replace(/\s/g, '').replaceAll(',', '') : value;
}
function makeBlock(checkpoint, fillerLines) {
  const lines = ['Inventory of labels was logged with no changes to the operational facts above.',
    'All duplicate stationery checks were filed under the general administration folder.',
    'Packaging color preferences and optional label designs are pending a separate review.'];
  const filler = Array.from({ length: fillerLines }, (_, index) => 'Routine entry ' + (index + 1) + '. ' + lines[index % lines.length]);
  return [user(checkpoint.facts[0]), assistant('Recorded.'), user(filler.join('\n')), assistant('Logged.'),
    user(checkpoint.facts[1]), assistant('Recorded.'), user('Please keep the approved instructions available for the next shift.'), assistant('Understood.')];
}

export async function runContextEval({ baseUrl, apiKey, model, transport = fetch, answerParams = {}, summaryPrompt, candidatePrompt,
  lengths = [24, 110], maxSummaryOutput = 1024 }) {
  async function call(messages, streamed) {
    const start = performance.now();
    const response = await transport(baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: streamed, max_tokens: streamed ? 2048 : maxSummaryOutput,
        ...(streamed ? { stream_options: { include_usage: true } } : {}), ...answerParams, messages }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw Error('HTTP ' + response.status);
    let text = '', usage, firstMs, finishReason, done = !streamed;
    if (!streamed) {
      const body = await response.json();
      text = body.choices?.[0]?.message?.content ?? '';
      finishReason = body.choices?.[0]?.finish_reason;
      usage = body.usage;
    } else {
      let pending = '';
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        pending += chunk;
        const rows = pending.split('\n');
        pending = rows.pop();
        for (const line of rows) {
          if (!line.startsWith('data:')) continue;
          const value = line.slice(5).trim();
          if (value === '[DONE]') { done = true; continue; }
          const frame = JSON.parse(value);
          if (frame.error) throw Error('Provider stream error');
          if (frame.usage) usage = frame.usage;
          finishReason = frame.choices?.[0]?.finish_reason ?? finishReason;
          const delta = frame.choices?.[0]?.delta?.content;
          if (delta) { firstMs ??= Math.round(performance.now() - start); text += delta; }
        }
      }
    }
    if (!done || !text) throw Error('Empty or incomplete generated response');
    return { text: text.replaceAll(apiKey, '[redacted]'), input: usage?.prompt_tokens, output: usage?.completion_tokens,
      firstMs, finishReason, ms: Math.round(performance.now() - start) };
  }

  async function compress(memory, chunk, prompt) {
    const started = performance.now();
    let result;
    try {
      result = await call([{ role: 'system', content: prompt }, user(JSON.stringify({ previousSummary: memory ?? null, transcript: chunk }))], false);
      const parsed = parse(result.text);
      const keys = ['goals', 'constraints', 'facts', 'decisions', 'todos'];
      if (Object.keys(parsed).length !== keys.length || !keys.every((key) =>
        Array.isArray(parsed[key]) && parsed[key].every((item) => typeof item === 'string'))) throw Error('Invalid structured summary');
      return { memory: parsed, ...result };
    } catch (failure) {
      const { input, output, finishReason } = result ?? {};
      return { memory, input, output, finishReason, error: result ? 'Invalid structured summary' : failure.message,
        ms: Math.round(performance.now() - started) };
    }
  }

  async function evaluateLength(lines) {
    const history = [], rows = [];
    let rolling, candidate, pendingRolling = [], pendingCandidate = [];
    for (const checkpoint of cases) {
      const block = makeBlock(checkpoint, lines);
      history.push(...block);
      const recent = history.slice(-2);
      pendingRolling.push(...(checkpoint.id === 1 ? block.slice(0,-2) : history.slice(-10,-2)));
      pendingCandidate.push(...(checkpoint.id === 1 ? block.slice(0,-2) : history.slice(-10,-2)));
      const summarize = (memory, pending, prompt) => compress(memory, pending, prompt);
      const [compressed, revised] = await Promise.all([
        summarize(rolling, pendingRolling, summaryPrompt),
        summarize(candidate, pendingCandidate, candidatePrompt),
      ]);
      rolling = compressed.memory;
      candidate = revised.memory;
      if (!compressed.error) pendingRolling = [];
      if (!revised.error) pendingCandidate = [];
      const background = (memory) => memory ? [user('Conversation summary (historical background):\n' + JSON.stringify(memory))] : [];
      const variants = {
        full: { messages: history },
        recent: { messages: recent },
        rolling: { messages: [...background(rolling), ...recent], compression: compressed },
        revised: { messages: [...background(candidate), ...recent], compression: revised },
      };
      async function answer(variant, options, reuse = false) {
        const { messages, compression } = options;
        let result, actual, error;
        const started = performance.now();
        try {
          result = await call([{ role: 'system', content: system }, ...messages, user(question)], true);
          actual = parse(result.text);
        } catch (failure) { error = result ? 'Invalid answer JSON' : failure.message; }
        const scores = Object.fromEntries(Object.keys(tasks).map((key) => [key,
          actual != null && Object.hasOwn(actual,key) ? normalize(actual[key]) === normalize(checkpoint.expected[key]) : false]));
        return { lines, checkpoint: checkpoint.id, variant, reuse, expected: checkpoint.expected, evidence: checkpoint.evidence,
          scores, result, error, compression: reuse ? undefined : compression,
          endToEndMs: Math.round((reuse ? 0 : compression?.ms ?? 0) + (result?.ms ?? performance.now() - started)),
          endToEndFirstMs: result?.firstMs == null ? undefined : (reuse ? 0 : compression?.ms ?? 0) + result.firstMs };
      }
      for (const [variant, options] of Object.entries(variants)) rows.push(await answer(variant, options));
      if (checkpoint.id === cases.length) rows.push(await answer('revised', variants.revised, true));
    }
    return rows;
  }
  const rows = (await Promise.all(lengths.map(evaluateLength))).flat();
  const aggregates = Object.fromEntries([...new Set(rows.map(({variant}) => variant))].map((variant) => {
    const set = rows.filter((row) => row.variant === variant && !row.reuse);
    const median = (key) => {
      const values = set.flatMap((row) => Number.isFinite(row[key]) ? [row[key]] : []).sort((a, b) => a-b);
      const middle = Math.floor(values.length / 2);
      return values.length % 2 ? values[middle] : values.length ? Math.round((values[middle-1]+values[middle])/2) : null;
    };
    return [variant, { correct: set.flatMap(({ scores }) => Object.values(scores)).filter(Boolean).length,
      total: set.length * Object.keys(tasks).length, failed: set.filter(({error,compression}) => error || compression?.error).length,
      answerInput: set.reduce((sum, row) => sum+(row.result?.input??0),0),
      answerOutput: set.reduce((sum, row) => sum+(row.result?.output??0),0),
      compressionInput: set.reduce((sum,row) => sum+(row.compression?.input??0),0),
      compressionOutput: set.reduce((sum,row) => sum+(row.compression?.output??0),0),
      endToEndMs: median('endToEndMs'), endToEndFirstMs: median('endToEndFirstMs') }];
  }));
  return { model, tasks, fixtures: cases, aggregates, rows };
}

if (process.env.CONTEXT_EVAL_URL) {
  const { CONTEXT_EVAL_URL: baseUrl, CONTEXT_EVAL_KEY: apiKey, CONTEXT_EVAL_MODEL: model } = process.env;
  if (!apiKey || !model || new URL(baseUrl).protocol !== 'https:') throw Error('Set HTTPS CONTEXT_EVAL_URL, CONTEXT_EVAL_KEY and CONTEXT_EVAL_MODEL.');
  const original = new URL('../internal/prompts/context-summary.txt', import.meta.url);
  const candidate = new URL('./fixtures/context-summary-v2.txt', import.meta.url);
  const [summaryPrompt,candidatePrompt] = await Promise.all([readFile(original, 'utf8'),readFile(candidate, 'utf8')]);
  const report = await runContextEval({ baseUrl, apiKey, model, summaryPrompt, candidatePrompt,
    answerParams: JSON.parse(process.env.CONTEXT_EVAL_PARAMETERS ?? '{}') });
  await writeFile(process.env.CONTEXT_EVAL_REPORT ?? '/tmp/personal-agent-context-eval.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.aggregates, null, 2));
}
