import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { providerOutputFormat } from '../src/model-output.js';
import type { ConfiguredModel } from '../src/config.js';
import { tableMappingOutput } from '../src/output-mapping.js';
import { tableMappingSpecJSONSchema } from '../src/table-mapping-schema.js';

function validSpec() {
  return {
    spec_version: '1.0',
    sources: [{
      alias: 'orders', file_id: 'src-1', kind: 'csv', string_columns: ['ID'],
    }],
    pipeline: [],
    target: {
      template_file_id: 'tpl-1',
      regions: [{
        sheet: 'Orders',
        source_table: 'orders',
        start_row: 2,
        template_style_row: 2,
        preserve_formula_columns: ['C'],
        column_mappings: [
          { target_col: 'A', from_col: 'ID', required: true },
          { target_col: 'B', from_col: 'Amount', required: true, target_type: 'decimal', scale: 2 },
        ],
      }],
    },
    checks: { sum_reconciliations: [] },
  };
}

test('generated MappingSpec schema stays aligned with the table-worker fixture', async () => {
  const fixture = JSON.parse(await readFile(
    new URL('../../table-worker/tests/fixtures/mapping-spec.schema.json', import.meta.url), 'utf8',
  ));
  assert.deepEqual(tableMappingSpecJSONSchema, fixture);
});

test('table mapping output accepts clarify and submit wrappers', () => {
  const clarify = {
    clarify: true,
    questions: [{
      id: 'target_sheet', prompt: 'Which sheet should receive the rows?', required: true,
      options: [{ id: 'orders', label: 'Orders' }],
    }],
  };
  const submit = {
    clarify: false, summary: '按订单明细写入模板', outputFilename: '订单结果.xlsx', mappingSpec: validSpec(),
  };
  const repair = { summary: '修正金额列映射', outputFilename: '订单结果.xlsx', mappingSpec: validSpec() };
  assert.equal(tableMappingOutput.safeParse(clarify).success, true);
  assert.equal(tableMappingOutput.safeParse(submit).success, true);
  assert.equal(tableMappingOutput.safeParse(repair).success, true);
});

test('table mapping output rejects malformed wrappers and mixed responses', () => {
  assert.equal(tableMappingOutput.safeParse({ clarify: true, questions: [] }).success, false);
  assert.equal(tableMappingOutput.safeParse({ clarify: true, questions: [{ id: 'x', prompt: 'Why?', required: true }], mappingSpec: validSpec() }).success, false);
  assert.equal(tableMappingOutput.safeParse({ clarify: true, summary: 'x', mappingSpec: validSpec() }).success, false);
  assert.equal(tableMappingOutput.safeParse({ summary: 'x', outputFilename: 'a.xlsx' }).success, false);
  assert.equal(tableMappingOutput.safeParse({ summary: ' ', outputFilename: 'a.xlsx', mappingSpec: validSpec() }).success, false);
  assert.equal(tableMappingOutput.safeParse({ summary: 'x', outputFilename: ' ', mappingSpec: validSpec() }).success, false);
  assert.equal(tableMappingOutput.safeParse({ summary: 'x', outputFilename: 'a.xlsx', mappingSpec: validSpec(), extra: true }).success, false);
  assert.equal(tableMappingOutput.safeParse({ clarify: true, questions: [{ id: 'Bad ID', prompt: 'Why?', required: true }] }).success, false);
});

test('table mapping output validates MappingSpec structurally from the generated schema', () => {
  const base = { summary: 'x', outputFilename: 'a.xlsx' };
  const withoutSources = validSpec() as Record<string, unknown>;
  delete withoutSources.sources;
  assert.equal(tableMappingOutput.safeParse({ ...base, mappingSpec: withoutSources }).success, false);

  const badKind = validSpec();
  badKind.sources[0].kind = 'ods';
  assert.equal(tableMappingOutput.safeParse({ ...base, mappingSpec: badKind }).success, false);

  const badScale = validSpec();
  badScale.target.regions[0].column_mappings[1].scale = 13;
  assert.equal(tableMappingOutput.safeParse({ ...base, mappingSpec: badScale }).success, false);

  const badColumn = validSpec();
  badColumn.target.regions[0].column_mappings[0].target_col = 'A1';
  assert.equal(tableMappingOutput.safeParse({ ...base, mappingSpec: badColumn }).success, false);

  const extraField = { ...validSpec(), unexpected: true };
  assert.equal(tableMappingOutput.safeParse({ ...base, mappingSpec: extraField }).success, false);
});

test('business validators remain authoritative in table-worker', () => {
  const duplicateAlias = validSpec();
  duplicateAlias.sources.push({ ...duplicateAlias.sources[0] });
  const rowOrder = validSpec();
  rowOrder.sources[0] = { ...rowOrder.sources[0], header_rows: [2], data_start_row: 2 } as typeof rowOrder.sources[0];
  for (const mappingSpec of [duplicateAlias, rowOrder]) {
    assert.equal(tableMappingOutput.safeParse({
      summary: 'x', outputFilename: 'a.xlsx', mappingSpec,
    }).success, true);
  }
});

test('central provider projection handles the generated mapping schema', () => {
  const model = {
    summary: { id: 'llmHost/deepseek-v4.1-flash' },
    provider: { protocol: 'openai-responses', baseUrl: 'https://example.invalid/v1' },
    upstreamModel: 'deepseek-v4.1-flash',
  } as unknown as ConfiguredModel;
  const format = providerOutputFormat(model, { id: 'table_mapping', schema: tableMappingOutput });
  assert.equal(format?.type, 'json_schema');
  const schema = format && format.type === 'json_schema' ? format.schema : {};
  assert.equal(Array.isArray((schema as { anyOf?: unknown[] }).anyOf), true);
  const disallowed = new Set(['$schema', '$defs', '$ref', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'default', 'title', 'const']);
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    for (const [key, child] of Object.entries(value)) {
      assert.equal(disallowed.has(key), false, `unexpected provider schema key: ${key}`);
      visit(child);
    }
  };
  visit(schema);
  const branches = (schema as { anyOf: Record<string, unknown>[] }).anyOf;
  assert.equal(branches.length, 2);
  for (const branch of branches) assert.equal(branch.additionalProperties, false);
});
