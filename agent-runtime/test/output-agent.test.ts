import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentOutputRequest, agentOutputSchema } from '../src/output-agent.js';

const taskId = 'b6f8c422-3e20-4e14-a48b-86a6bf5defd2';
const callId = 'deed8307-b6f4-4371-99fd-990a776df1d5';

test('agent output requests parse strict discriminated variants', () => {
  assert.equal(agentOutputRequest.safeParse({ id: 'agent_decision' }).success, true);
  assert.equal(agentOutputRequest.safeParse({ id: 'agent_decision', scope: 'main', mcpTools: ['mcp_1'] }).success, true);
  assert.equal(agentOutputRequest.safeParse({ id: 'agent_decision', scope: 'child' }).success, true);
  assert.equal(agentOutputRequest.safeParse({ id: 'answer_recovery' }).success, true);
  assert.equal(agentOutputRequest.safeParse({ id: 'agent_report', reportKind: 'text' }).success, true);
  assert.equal(agentOutputRequest.safeParse({ id: 'agent_report', reportKind: 'json', reportFields: ['total'], reportFieldTypes: { total: 'number' } }).success, true);
  for (const value of [
    { id: 'agent_decision', extra: true },
    { id: 'agent_decision', scope: 'other' },
    { id: 'agent_decision', mcpTools: ['mcp_1', 'mcp_1'] },
    { id: 'agent_decision', mcpTools: Array.from({ length: 13 }, (_, index) => `mcp_${index + 1}`) },
    { id: 'other' },
    { id: 'agent_report', reportKind: 'json' },
    { id: 'agent_report', reportKind: 'json', reportFields: ['a', 'a'] },
    { id: 'agent_report', reportKind: 'json', reportFields: ['a'], reportFieldTypes: { b: 'string' } },
    { id: 'agent_report', reportKind: 'text', reportFields: ['a'] },
    { id: 'agent_report', reportKind: 'json', reportFields: Array.from({ length: 33 }, (_, index) => `f${index}`) },
  ]) {
    assert.equal(agentOutputRequest.safeParse(value).success, false, JSON.stringify(value));
  }
});

test('decision schema enforces strict action variants and builtin arguments', () => {
  const schema = agentOutputSchema({ id: 'agent_decision', scope: 'main', mcpTools: ['mcp_1'] });
  for (const value of [
    { kind: 'create', spec: { goal: 'Check totals', reportFormat: 'One sentence' } },
    { kind: 'wake', sessionId: taskId, spec: { goal: 'Continue', reportFormat: 'Summary' } },
    { kind: 'update', taskId, version: 2, spec: { goal: 'Check totals', reportFormat: 'Summary' } },
    { kind: 'hint', taskId, version: 2, hint: 'Use the second sheet.' },
    { kind: 'retry', taskId, version: 2 },
    { kind: 'interrupt', taskId, version: 2 },
    { kind: 'status', tasks: [{ taskId, version: 1 }] },
    { kind: 'wait_any', tasks: [{ taskId, version: 1 }] },
    { kind: 'wait_all', tasks: [{ taskId, version: 1 }] },
    { kind: 'finalize', tasks: [], artifactId: taskId },
    { kind: 'finalize', skillCallId: taskId },
    { kind: 'mcp', tool: { name: 'mcp_1', args: { orderId: '10482', nested: { any: true } } } },
    { kind: 'skill', skill: { id: 'generate-file', format: 'xlsx' } },
    { kind: 'tool', tool: { name: 'calculator', args: { expression: '2+3', scale: 2 } } },
    { kind: 'tool', tool: { name: 'table_read', args: { range: { file: 1, start: 2, end: 5 }, columns: ['SKU'] } } },
    { kind: 'tool', tool: { name: 'web_fetch', args: { searchCallId: callId, result: 3 } } },
  ]) {
    assert.equal(schema.safeParse(value).success, true, JSON.stringify(value));
  }
  const idOnly = agentOutputSchema({ id: 'agent_decision' });
  assert.equal(idOnly.safeParse({ kind: 'wait_all', tasks: [{ taskId, version: 1 }] }).success, true);
  assert.equal(idOnly.safeParse({ kind: 'report' }).success, false);
  assert.equal(idOnly.safeParse({ kind: 'mcp', tool: { name: 'mcp_1', args: {} } }).success, false);
  for (const value of [
    { kind: 'mcp', tool: { name: 'mcp_2', args: {} } },
    { kind: 'wake', sessionId: taskId, spec: { goal: 'Continue', reportFormat: 'Summary' }, taskId },
    { kind: 'create', spec: { goal: 'Check totals', reportFormat: 'One sentence', extra: true } },
    { kind: 'status', tasks: [{ taskId, version: 0 }] },
    { kind: 'status', tasks: [{ taskId, version: 1, extra: true }] },
    { kind: 'finalize', artifactId: taskId, skillCallId: taskId },
    { kind: 'report', report: 'inline body' },
    { kind: 'report', content: 'inline body' },
    { kind: 'tool', tool: { name: 'calculator', args: { expression: '2+3', extra: 1 } } },
    { kind: 'tool', tool: { name: 'table_read', args: { range: { file: 0, start: 2, end: 5 }, columns: ['SKU'] } } },
    { kind: 'tool', tool: { name: 'table_read', args: { range: { file: '1', start: 2, end: 5 }, columns: ['SKU'] } } },
    { kind: 'tool', tool: { name: 'table_read', args: { range: { file: 1, start: 5, end: 2 }, columns: ['SKU'] } } },
    { kind: 'tool', tool: { name: 'table_group', args: { range: { file: 1, start: 2, end: 5, sheet: 'Sheet1' }, key: 'SKU', amount: 'Amount', filters: [{ column: 'Region', operator: 'unknown', value: 'x' }] } } },
    { kind: 'tool', tool: { name: 'web_search', args: { query: 'https://private.example' } } },
    { kind: 'tool', tool: { name: 'vision_inspect', args: { fileId: taskId, page: -1, mode: 'inspect' } } },
    { kind: 'skill', skill: { id: 'generate-file' } },
    { kind: 'skill', skill: { id: 'document-summary', focus: 'unexpected' } },
  ]) {
    assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
  }
});

test('decision scope filters root action kinds and authorized MCP names', () => {
  const child = agentOutputSchema({ id: 'agent_decision', scope: 'child', mcpTools: ['mcp_1'] });
  for (const value of [
    { kind: 'tool', tool: { name: 'calculator', args: { expression: '2+3' } } },
    { kind: 'mcp', tool: { name: 'mcp_1', args: { any: { shape: true } } } },
    { kind: 'skill', skill: { id: 'document-summary' } },
    { kind: 'report' },
  ]) {
    assert.equal(child.safeParse(value).success, true, JSON.stringify(value));
  }
  for (const value of [
    { kind: 'create', spec: { goal: 'Check totals', reportFormat: 'One sentence' } },
    { kind: 'status', tasks: [{ taskId, version: 1 }] },
    { kind: 'finalize' },
    { kind: 'mcp', tool: { name: 'mcp_2', args: {} } },
  ]) {
    assert.equal(child.safeParse(value).success, false, JSON.stringify(value));
  }
  const main = agentOutputSchema({ id: 'agent_decision', scope: 'main', mcpTools: ['mcp_1'] });
  assert.equal(main.safeParse({ kind: 'create', spec: { goal: 'Check totals', reportFormat: 'One sentence' } }).success, true);
  assert.equal(main.safeParse({ kind: 'finalize' }).success, true);
  assert.equal(main.safeParse({ kind: 'report' }).success, false);
  assert.equal(main.safeParse({ kind: 'mcp', tool: { name: 'mcp_2', args: {} } }).success, false);
});

test('formal report schema uses dynamic validated fields and types', () => {
  const schema = agentOutputSchema({
    id: 'agent_report',
    reportKind: 'json',
    reportFields: ['total', 'rows', 'ok', 'note', 'meta'],
    reportFieldTypes: { total: 'number', rows: 'array', ok: 'boolean', note: 'string', meta: 'object' },
    requireSources: true,
  });
  const valid = {
    reportVersion: 1,
    report: { total: 42, rows: [1, 2], ok: true, note: 'checked', meta: { source: 'invoice' } },
    sourceCallIds: [callId],
    unresolved: ['discount not verified'],
  };
  assert.equal(schema.safeParse(valid).success, true);
  for (const value of [
    { ...valid, report: { ...valid.report, total: '42' } },
    { ...valid, report: { ...valid.report, ok: 'true' } },
    { ...valid, report: { ...valid.report, extra: 1 } },
    { ...valid, report: { total: 42, rows: [], ok: true, note: 'checked' } },
    { ...valid, sourceCallIds: [] },
    { ...valid, sourceCallIds: [callId, callId] },
    { ...valid, sourceCallIds: ['not-a-uuid'] },
    { ...valid, unresolved: [''] },
    { ...valid, reportVersion: 2 },
    { ...valid, extra: true },
  ]) {
    assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
  }
  const arbitrary = agentOutputSchema({ id: 'agent_report', reportKind: 'json', reportFields: ['value'] });
  assert.equal(arbitrary.safeParse({ reportVersion: 1, report: { value: { nested: [1, true] } }, sourceCallIds: [], unresolved: [] }).success, true);
  const text = agentOutputSchema({ id: 'agent_report', reportKind: 'markdown' });
  assert.equal(text.safeParse({ reportVersion: 1, report: '# Report', sourceCallIds: [], unresolved: [] }).success, true);
  assert.equal(text.safeParse({ reportVersion: 1, report: '   ', sourceCallIds: [], unresolved: [] }).success, false);
  assert.equal(text.safeParse({ reportVersion: 1, report: { value: 1 }, sourceCallIds: [], unresolved: [] }).success, false);
});

test('answer recovery schema accepts only keep or regenerate', () => {
  const schema = agentOutputSchema({ id: 'answer_recovery' });
  assert.equal(schema.safeParse({ kind: 'keep' }).success, true);
  assert.equal(schema.safeParse({ kind: 'regenerate' }).success, true);
  assert.equal(schema.safeParse({ kind: 'keep', text: 'body' }).success, false);
  assert.equal(schema.safeParse({ kind: 'other' }).success, false);
  assert.equal(schema.safeParse({}).success, false);
});
