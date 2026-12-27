import assert from 'node:assert/strict';
import { createRuntimeApp, type RuntimeLog } from '../src/app.js';
import { compileModelCatalog } from '../src/config.js';
import type { OutboundPolicy } from '../src/outbound.js';

const token = 'structured-output-fixture';
const promptVersion = 'a'.repeat(64);
const attempt = '93182304-92fd-4ab7-9eb9-5cfcf64161d1';
const responsesId = 'llmHost/deepseek-v4.1-flash';
const builtinId = 'builtin-deepseek/deepseek-v4-flash';
const legacyId = 'lucoo/deepseek-v4.1-flash';
const model = (id: string) => ({ id, name: id, upstreamModel: id, enabled: true, ocrPriority: 1, intentPriority: 1 });
const config = { providers: [
  { id: 'llmHost', protocol: 'openai-responses', baseUrl: 'https://fixture.example/v1', name: 'Host', apiKey: token,
    models: [model('deepseek-v4.1-flash'), { ...model('reasoning-only'), reasoning: { efforts: ['max'] } }] },
  { id: 'builtin-deepseek', protocol: 'openai-compatible', baseUrl: 'https://api.deepseek.com', name: 'DeepSeek', apiKey: token,
    models: [model('deepseek-v4-flash')] },
  { id: 'lucoo', protocol: 'openai-compatible', baseUrl: 'https://api.lucoo.net/v1', name: 'Lucoo', apiKey: token,
    models: [model('deepseek-v4.1-flash')] },
] };

type WireFormat = { type: string; schema?: object; name?: string; strict?: boolean; json_schema?: Omit<WireFormat, 'type' | 'json_schema'> };
type WireRequest = { stream: boolean; max_output_tokens?: number; max_tokens?: number; response_format?: WireFormat; text?: { format: WireFormat } };
const calls: { url: string; body: WireRequest }[] = [];
const billingEvents: object[] = [];
const logs: RuntimeLog[] = [];
let text = '';
let deltaText: string | undefined;
let terminal: 'success' | 'length' | 'missing' | 'refused-format' = 'success';
const outbound: OutboundPolicy = {
  validateBaseUrl: (value) => new URL(value),
  fetchFor: () => async (input, init) => {
    const url = String(input);
    const body: WireRequest = JSON.parse(String(init?.body));
    const responses = url.endsWith('/responses');
    calls.push({ url, body });
    if (terminal === 'refused-format') return Response.json({ error: {
      message: 'Unsupported format parameter (response_format or text.format) with private diagnostics',
    } }, { status: 400 });
    const wireText = deltaText ?? text;
    const cut = Math.floor(wireText.length / 2);
    const parts = [wireText.slice(0, cut), wireText.slice(cut)];
    const reason = terminal === 'length' ? 'length' : 'stop';
    const response = { status: terminal === 'length' ? 'incomplete' : 'completed', usage: { input_tokens: 5, output_tokens: 3 },
      output: [{ role: 'assistant', type: 'message', content: [{ type: 'output_text', text }] }] };
    const usage = { prompt_tokens: 5, completion_tokens: 3 };
    if (!body.stream) return Response.json(responses ? response : { usage,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: reason }] });
    const frames = responses ? [
      ...parts.map(delta => ({ type: 'response.output_text.delta', delta })),
      ...(terminal === 'missing' ? [] : [{ type: 'response.' + response.status, response }]),
    ] : [
      ...parts.map(content => ({ choices: [{ index: 0, delta: { content } }] })),
      ...(terminal === 'missing' ? [] : [{ choices: [{ index: 0, delta: {}, finish_reason: reason }] }, { choices: [], usage }]),
    ];
    return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + (responses ? '' : 'data: [DONE]\n\n'),
      { headers: { 'Content-Type': 'text/event-stream' } });
  },
};
const app = createRuntimeApp({ serviceToken: token, yamlCatalog: compileModelCatalog(config, outbound), outbound,
  log: entry => logs.push(entry),
  resolveConfigVersion: async () => config, resolveBuiltinKey: async () => token,
  resolvePrompts: async () => ({ 'system.txt': 'System', 'context-summary.txt': 'Summary prompt', 'conversation-title.txt': 'Title prompt',
    'intent.txt': 'Intent prompt', 'ocr.txt': 'OCR prompt', 'follow-up-questions.txt': 'Follow-up prompt' }),
  billing: { start: async () => event => { billingEvents.push(event); } },
});
const post = (path: string, modelId: string, input: Record<string, unknown>) => app.request('/internal/v1/llm/' + path, {
  method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  body: JSON.stringify({ modelId, promptVersion, ...input }),
});
const decide = { kind: 'decision', instructions: 'Choose an action.', maxOutputTokens: 256 };
const report = { kind: 'report', instructions: 'Write a report.', maxOutputTokens: 256, reportEnvelope: true };
const messages = [{ role: 'user', content: 'Fixture request' }];
const intent = { question: 'A question', hasAttachments: false, webAllowed: false, linkCandidates: [], date: '2026-12-04' };
const summary = { content: 'transcript', maxOutputTokens: 256 };
const workbook = { sheets: [{ name: 'Results', headers: ['ID'], rows: [[{ text: '00017' }]] }] };
const reportBody = { reportVersion: 1, report: { count: 2 }, sourceCallIds: [], unresolved: [] };
const tableClarify = { clarify: true, questions: [{ id: 'sheet', prompt: 'Which sheet?', required: true }] };
const cases = [
  { id: 'agent_decision', path: 'stream', input: { agentStep: decide, outputContract: { id: 'agent_decision' } },
    reply: { kind: 'wait_all', tasks: [{ taskId: attempt, version: 1 }] } },
  { id: 'agent_report', path: 'stream', input: { agentStep: report, outputContract: { id: 'agent_report', reportKind: 'json', reportFields: ['count'], reportFieldTypes: { count: 'number' } } }, reply: reportBody },
  { id: 'answer_recovery', path: 'stream', input: { agentStep: decide, outputContract: { id: 'answer_recovery' } }, reply: { kind: 'keep' } },
  { id: 'intent', path: 'intent', input: intent, reply: { web: 'none', attachment: false, clarify: false, links: [], topic: '' } },
  { id: 'desktop_intent', path: 'intent', input: { ...intent, localWorkspace: { files: true, commands: true } },
    reply: { web: 'none', attachment: false, clarify: false, links: [], topic: '', needsLocalWorkspace: false,
      tools: [{ name: 'current_time', args: {} }] } },
  { id: 'desktop_intent', path: 'intent', input: { ...intent, question: 'Which skills are enabled in local mode?', localWorkspace: { files: true, commands: true } },
    reply: { web: 'none', attachment: false, clarify: false, links: [], topic: '', needsLocalWorkspace: false, listSkills: true } },
  { id: 'schedule_draft', path: 'intent', input: { ...intent, scheduleDraft: true }, reply: { name: 'Check', instruction: 'Check the inbox', schedule: { type: 'calendar', timeZone: 'UTC', frequency: 'daily', times: [{ time: '09:00' }] } } },
  { id: 'export_workbook', path: 'stream', input: { outputContract: { id: 'export_workbook' } }, reply: workbook },
  { id: 'export_range_review', path: 'stream', input: { outputContract: { id: 'export_range_review' } }, reply: workbook },
  { id: 'skill_draft', path: 'stream', input: { outputContract: { id: 'skill_draft' } }, reply: { name: 'Draft', description: 'Outline the evidence', inputHint: 'A brief', instructions: 'Summarize the evidence.' } },
  { id: 'context_summary', path: 'summary', input: summary, reply: { goals: [], constraints: [], facts: ['fact'], decisions: [], todos: [] } },
  { id: 'follow_up_questions', path: 'follow-up-questions', input: { defaultPromptVersion: promptVersion, question: 'Why?', answer: 'Because.' }, reply: { questions: [] } },
  { id: 'ocr', path: 'ocr', input: { image: 'YWJj', mediaType: 'image/png' }, reply: { text: '123' } },
  { id: 'research_plan', path: 'skill-analysis', input: { ...summary, operation: 'research_plan' }, reply: { queries: ['weather tomorrow'] } },
  { id: 'document_facts', path: 'skill-analysis', input: { ...summary, operation: 'document_facts' }, reply: { facts: [{ text: 'A fact', url: 'https://example.org/' }] } },
  { id: 'table_mapping', path: 'skill-analysis', input: { ...summary, operation: 'table_mapping' }, reply: tableClarify },
  { id: 'table_repair', path: 'skill-analysis', input: { ...summary, operation: 'table_repair' }, reply: tableClarify },
];

const streamInput = (input: Record<string, unknown>) => ({ messages, billingPurpose: 'unmetered', ...input });
for (const modelId of [responsesId, builtinId]) {
  const context = await (await post('context', modelId, {})).json();
  assert.equal(context.outputReserve, 2048);
  assert.equal(context.skillDraftOutputReserve, modelId === responsesId ? 4096 : 2048);
  for (const { id, path, input, reply } of cases) {
    text = JSON.stringify(reply);
    const response = await post(path, modelId, path === 'stream' ? streamInput(input) : input);
    const payload = await response.text();
    assert.equal(response.status, 200, `${modelId} ${id}: ${payload}`);
    const request = calls.at(-1)!;
    const isResponses = modelId === responsesId;
    assert.equal(request.url.endsWith(isResponses ? '/responses' : '/chat/completions'), true);
    assert.equal(Boolean(request.body.stream), path === 'stream');
    if (path === 'stream') {
      const expected = ('agentStep' in input ? input.agentStep?.maxOutputTokens : undefined) ??
        (id === 'skill_draft' ? context.skillDraftOutputReserve : context.outputReserve);
      assert.equal(request.body.max_output_tokens ?? request.body.max_tokens, expected, `${modelId} ${id} output budget`);
    }
    const format = isResponses ? request.body.text?.format : request.body.response_format;
    assert.equal(format?.type, 'json_schema', `${modelId} ${id}`);
    const jsonSchema = isResponses ? format : format?.json_schema;
    assert.equal(jsonSchema?.strict, true);
    assert.equal(jsonSchema?.name, id);
    assert.notDeepEqual(jsonSchema?.schema, {});
    if (id === 'agent_report') assert.match(JSON.stringify(jsonSchema?.schema), /"count":\{"type":"number"\}/);
    if (id === 'table_mapping') assert.match(JSON.stringify(jsonSchema?.schema), /"preserve_formula_columns"/);
    if ('listSkills' in reply) {
      assert.match(JSON.stringify(jsonSchema?.schema), /"listSkills"/);
      assert.equal(JSON.parse(JSON.parse(payload).text).listSkills, true);
    }
    if (path === 'stream') {
      assert.match(payload, /event: done/);
      assert(payload.includes(JSON.stringify({ text })), id);
    }
  }
}

const decision = streamInput({ agentStep: decide, outputContract: { id: 'agent_decision' } });
const localProjectDecision = streamInput({ agentStep: decide,
  outputContract: { id: 'agent_decision', scope: 'main', localCommands: true, projectCommands: true } });
const localDateDecision = streamInput({ agentStep: decide,
  outputContract: { id: 'agent_decision', scope: 'main', localCommands: true, dateCommand: true } });
text = '{"kind":"tool","tool":{"name":"local_command","args":{"tool":"date","input":"."}}}';
for (const modelId of [responsesId, legacyId]) {
  assert.match(await (await post('stream', modelId, localDateDecision)).text(), /event: done/);
  assert.match(await (await post('stream', modelId, localProjectDecision)).text(), /MODEL_OUTPUT_INVALID/);
}
text = '{"kind":"tool","tool":{"name":"local_command","args":{"tool":"date","input":".","deletePath":"file"}}}';
assert.match(await (await post('stream', responsesId, localDateDecision)).text(), /MODEL_OUTPUT_INVALID/);
text = '{"kind":"tool","tool":{"name":"current_time","args":{}}}';
assert.match(await (await post('stream', responsesId, localDateDecision)).text(), /event: done/);
for (const [reply, reason] of [['', 'empty'], ['fixture-secret non-JSON', 'json_syntax'], ['{"kind":"fixture-secret"}', 'schema']]) {
  text = reply;
  const frames = await (await post('stream', responsesId, localDateDecision)).text();
  assert.match(frames, /MODEL_OUTPUT_INVALID/);
  assert.doesNotMatch(frames, /fixture-secret|event: (delta|done)/);
  const log = logs.at(-1);
  assert.equal(log?.stage, 'decision');
  assert.equal(log?.outputContract, 'agent_decision');
  assert.equal(log?.source, 'model_output');
  assert.equal(log?.status === 'error' && log.outputFailure, reason);
  assert.doesNotMatch(JSON.stringify(log), /fixture-secret/);
}
text = '```json\n{"kind":"finalize"}\n```';
deltaText = '{"kind":';
const corrected = await (await post('stream', responsesId, localDateDecision)).text();
assert.match(corrected, /event: done/);
assert.ok(corrected.includes(JSON.stringify({ text: '{"kind":"finalize"}' })));
deltaText = undefined;
for (const args of [{ tool: 'npm_test', input: '.' },
  { tool: 'mcp_call', input: 'server.cjs', mcp: { name: 'echo', arguments: { count: 1 } } }]) {
  text = JSON.stringify({ kind: 'tool', tool: { name: 'local_command', args } });
  for (const modelId of [responsesId, legacyId]) {
    assert.match(await (await post('stream', modelId, localProjectDecision)).text(), /event: done/);
  }
  assert.match(await (await post('stream', legacyId, streamInput({ agentStep: decide,
    outputContract: { id: 'agent_decision', scope: 'main', localCommands: true } }))).text(), /MODEL_OUTPUT_INVALID/);
}
text = '{"kind":"finalize"}';
assert.match(await (await post('stream', legacyId, decision)).text(), /event: done/);
assert.deepEqual(calls.at(-1)?.body.response_format, { type: 'json_object' });
text = JSON.stringify(workbook);
assert.match(await (await post('stream', legacyId, streamInput({ outputContract: { id: 'export_workbook' } }))).text(), /event: done/);
assert.equal(calls.at(-1)?.body.response_format, undefined);
text = JSON.stringify(cases.find(entry => entry.id === 'intent')?.reply);
const fallback = await post('intent', 'llmHost/reasoning-only', intent);
assert.equal((await fallback.json()).modelId, builtinId);
assert.equal(calls.at(-1)?.body.response_format?.json_schema?.name, 'intent');

const invalidStreams = [
  { input: decision, reply: { kind: 'tool', tool: { name: 'table_read', args: { range: { file: 'orders.xlsx', start: 1, end: 2 }, columns: ['ID'] } } } },
  { input: decision, reply: { kind: 'wake', sessionId: attempt, taskId: attempt, spec: { goal: 'Check', reportFormat: 'text' } } },
  { input: decision, reply: { kind: 'report', report: 'not a formal report step' } },
  { input: cases[1].input, reply: { ...reportBody, report: 'must be an object' } },
  { input: { agentStep: report, outputContract: { id: 'agent_report', reportKind: 'markdown' } }, reply: reportBody },
  { input: { outputContract: { id: 'export_range_review' } }, reply: { sheets: [...workbook.sheets, ...workbook.sheets] } },
  { input: { outputContract: { id: 'export_range_review' } }, reply: { sheets: [{ ...workbook.sheets[0], rows: [] }] } },
];
for (const { input, reply } of invalidStreams) {
  text = JSON.stringify(reply);
  const frames = await (await post('stream', legacyId, streamInput(input))).text();
  assert.match(frames, /MODEL_OUTPUT_INVALID/);
  assert.doesNotMatch(frames, /event: (delta|done)/);
}
for (const fixture of ['{"text":1}', '{"text":"ok","extra":1}', '{"text":"ok"} trailing']) {
  text = fixture;
  const response = await post('ocr', builtinId, { image: 'YWJj', mediaType: 'image/png' });
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, 'MODEL_OUTPUT_INVALID');
}
for (const modelId of [responsesId, builtinId]) {
  for (const mode of ['length', 'missing', 'refused-format'] as const) {
    text = '{"kind":"finalize"}'; // Valid JSON still cannot override a non-completed generation.
    terminal = mode;
    const count = calls.length;
    const response = await post('stream', modelId, decision);
    const frames = await response.text();
    assert.equal(response.status, mode === 'refused-format' ? 502 : 200);
    assert.match(frames, mode === 'refused-format' ? /MODEL_FORMAT_REJECTED/ : /MODEL_OUTPUT_INCOMPLETE/);
    assert.doesNotMatch(frames, /private diagnostics|event: (delta|done)/);
    assert.equal(calls.length, count + 1, 'no implicit provider retry');
    if (mode !== 'missing') {
      text = '{"text":"ok"}';
      const auxiliary = await post('ocr', modelId, { image: 'YWJj', mediaType: 'image/png' });
      assert.equal(auxiliary.status, 502);
      assert.equal((await auxiliary.json()).error.code, mode === 'length' ? 'MODEL_OUTPUT_INCOMPLETE' : 'MODEL_FORMAT_REJECTED');
    }
  }
}
terminal = 'success';
text = '{"kind":"keep","unexpected":true}';
const metered = await post('stream', builtinId, streamInput({ ...cases[2].input,
  configVersionId: attempt, billingPurpose: 'metered', billingAttempt: attempt }));
assert.match(await metered.text(), /MODEL_OUTPUT_INVALID/);
assert.deepEqual(JSON.parse(JSON.stringify(billingEvents)), [{ status: 'completed', final: true, inputTokens: 5, outputTokens: 3 }]);

text = '# Original Markdown\n\n段落。';
for (const input of [streamInput({}), streamInput({ agentStep: { kind: 'report', instructions: 'Write Markdown.', maxOutputTokens: 256 } })]) {
  assert.match(await (await post('stream', responsesId, input)).text(), /event: done/);
  assert.equal(calls.at(-1)?.body.text, undefined);
}
assert.equal((await post('title', responsesId, { content: 'Conversation', defaultPromptVersion: promptVersion })).status, 200);
assert.equal(calls.at(-1)?.body.text, undefined);
assert.equal((await post('stream', responsesId, streamInput({ outputContract: { id: 'ocr', schema: {} } }))).status, 400);
console.log('PASS structured routes: Chat Completions and Responses, legacy wire modes, local validation, completion, and billing');
