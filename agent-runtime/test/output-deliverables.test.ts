import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rangeReviewOutput, skillDraftOutput, workbookOutput } from '../src/output-deliverables.js';
import { compileModelCatalog } from '../src/config.js';
import { skillDraftOutputReserve } from '../src/model-output.js';

const budgetPolicy = { validateBaseUrl: (value: string) => new URL(value), fetchFor: () => fetch };

test('skill draft reserve respects the model window, input minimum, and higher reserves', () => {
  for (const [contextWindow, outputReserve, minimumInputTokens, draftReserve] of [
    [8192, 2048, 0, 4096], [4096, 1024, 0, 2048], [8192, 2048, 6000, 2192], [16000, 6000, 0, 6000],
  ]) {
    const modelId = 'deepseek-v4.1-flash';
    const config = { providers: [{ id: 'llmHost', name: 'LLM Host', protocol: 'openai-responses', baseUrl: 'https://fixture.example', apiKey: 'fixture',
      models: [{ id: modelId, name: modelId, upstreamModel: modelId, enabled: true, contextWindow, outputReserve, minimumInputTokens }] }] };
    const model = compileModelCatalog(config, budgetPolicy).get('llmHost/' + modelId);
    assert.ok(model);
    assert.equal(skillDraftOutputReserve(model), draftReserve);
    assert.equal(model.budget.outputReserve, outputReserve);
  }
});

function accepts(schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) {
  assert.equal(schema.safeParse(value).success, true, JSON.stringify(value));
}

function rejects(schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
}

function workbook() {
  return {
    title: '销售明细',
    sheets: [{
      name: '销售',
      headers: ['订单号', '金额', '日期', '已完成'],
      rows: [[{ text: '0007' }, { number: 42 }, { date: '2026-12-08' }, { boolean: true }]],
    }],
  };
}

test('workbook output accepts typed cells and preserves leading-zero text', () => {
  accepts(workbookOutput, workbook());
  accepts(workbookOutput, {
    sheets: [{
      name: 'Orders',
      headers: ['ID', 'Formula', 'Nullable'],
      rows: [[{ text: '00017' }, { text: '=1+1' }, null], [{ text: '' }, { number: 0 }, { text: 'x' }]],
    }],
  });
  const parsed = workbookOutput.parse(workbook()) as { sheets: Array<{ rows: unknown[][] }> };
  assert.deepEqual(parsed.sheets[0].rows[0][0], { text: '0007' });
});

test('workbook output rejects malformed cells and unknown fields', () => {
  for (const cell of [
    {}, { formula: '=1+1' }, { text: '0007', number: 7 }, { number: '0007' },
    { number: Number.POSITIVE_INFINITY }, { number: 1e-320 }, { number: 1234567890123456 },
    { boolean: 'true' }, { date: '2026-02-29' }, { date: '1899-12-31' }, { date: '10000-01-01' },
    { text: 'x\u0000y' },
  ]) {
    const value = workbook();
    value.sheets[0].rows = [[cell as never]];
    value.sheets[0].headers = ['Cell'];
    rejects(workbookOutput, value);
  }
  rejects(workbookOutput, { ...workbook(), extra: true });
  rejects(workbookOutput, { ...workbook(), title: ' ' });
  rejects(workbookOutput, { sheets: [] });
  rejects(workbookOutput, {});
});

test('workbook output enforces Go sheet, column, cell and date limits', () => {
  const sheet = (name: string) => ({ name, headers: ['ID'], rows: [[{ text: '1' }]] });
  accepts(workbookOutput, { sheets: Array.from({ length: 8 }, (_, index) => sheet(`S${index}`)) });
  rejects(workbookOutput, { sheets: Array.from({ length: 9 }, (_, index) => sheet(`S${index}`)) });

  rejects(workbookOutput, { sheets: [sheet(' ')] });
  rejects(workbookOutput, { sheets: [sheet('a'.repeat(32))] });
  rejects(workbookOutput, { sheets: [sheet('bad:name')] });
  rejects(workbookOutput, { sheets: [sheet("'quoted'")] });
  rejects(workbookOutput, { sheets: [sheet('Sales'), sheet('sales')] });

  rejects(workbookOutput, { sheets: [{ name: 'Empty', headers: [], rows: [] }] });
  const headers = Array.from({ length: 16_384 }, (_, index) => `H${index}`);
  accepts(workbookOutput, { sheets: [{ name: 'Wide', headers, rows: [] }] });
  rejects(workbookOutput, { sheets: [{ name: 'Wide', headers: [...headers, 'Extra'], rows: [] }] });

  rejects(workbookOutput, { sheets: [{ name: 'Mismatch', headers: ['A', 'B'], rows: [[{ text: 'x' }]] }] });
  rejects(workbookOutput, { sheets: [{ name: 'Long', headers: ['A'], rows: [[{ text: 'x'.repeat(32_768) }]] }] });
  rejects(workbookOutput, { sheets: [{ name: 'Nul', headers: ['A'], rows: [[{ text: 'a\u0000b' }]] }] });

  accepts(workbookOutput, { sheets: [{ name: 'Limit', headers: ['A'], rows: Array.from({ length: 49_999 }, () => [null]) }] });
  rejects(workbookOutput, { sheets: [{ name: 'Limit', headers: ['A'], rows: Array.from({ length: 50_000 }, () => [null]) }] });
  rejects(workbookOutput, { sheets: [
    { name: 'One', headers: Array.from({ length: 10 }, (_, index) => `A${index}`), rows: Array.from({ length: 5_000 }, () => Array.from({ length: 10 }, () => null)) },
  ] });
});

test('range review output is one non-empty data sheet and stays within workbook limits', () => {
  accepts(rangeReviewOutput, {
    sheets: [{
      name: '核对结果',
      headers: ['Item', 'Source value', 'MCP value', 'Difference', 'Conclusion'],
      rows: [[{ text: '0007' }, { number: 16 }, { number: 18 }, { number: 2 }, { text: 'missing evidence' }]],
    }],
  });
  accepts(rangeReviewOutput, { ...workbook(), title: 'Reconciliation' });

  rejects(rangeReviewOutput, { sheets: [] });
  rejects(rangeReviewOutput, { ...workbook(), sheets: [...workbook().sheets, ...workbook().sheets] });
  const emptyRows = workbook();
  emptyRows.sheets[0].rows = [];
  rejects(rangeReviewOutput, emptyRows);
  const mismatch = workbook();
  mismatch.sheets[0].headers = ['A', 'B'];
  rejects(rangeReviewOutput, mismatch);
  rejects(rangeReviewOutput, { ...workbook(), extra: true });
});

test('skill draft output keeps clarify and full draft strictly exclusive', () => {
  accepts(skillDraftOutput, {
    name: '库存核对', description: '按 SKU 核对库存', inputHint: '提供库存表', instructions: '核对每个 SKU 的数量。',
  });
  accepts(skillDraftOutput, { question: '这个技能主要处理哪类库存？' });
  const parsed = skillDraftOutput.parse({
    name: '  Draft  ', description: ' Description ', inputHint: ' Hint ', instructions: ' Instructions ',
  }) as { name: string };
  assert.equal(parsed.name, '  Draft  ');

  rejects(skillDraftOutput, {});
  rejects(skillDraftOutput, { question: ' ' });
  rejects(skillDraftOutput, { question: 'x'.repeat(601) });
  rejects(skillDraftOutput, { question: 'x\u0000y' });
  rejects(skillDraftOutput, { name: 'Draft', description: 'Outline', inputHint: 'Brief' });
  rejects(skillDraftOutput, { name: 'Draft', description: 'Outline', inputHint: 'Brief', instructions: 'Do it', extra: true });
  rejects(skillDraftOutput, {
    name: 'Draft', description: 'Outline', inputHint: 'Brief', instructions: 'Do it', question: '',
  });
  rejects(skillDraftOutput, {
    question: 'What?', name: '', description: '', inputHint: '', instructions: '',
  });
  rejects(skillDraftOutput, {
    name: 'x'.repeat(49), description: 'Outline', inputHint: 'Brief', instructions: 'Do it',
  });
  rejects(skillDraftOutput, {
    name: 'Draft', description: 'x'.repeat(241), inputHint: 'Brief', instructions: 'Do it',
  });
  rejects(skillDraftOutput, {
    name: 'Draft', description: 'Outline', inputHint: 'x'.repeat(241), instructions: 'Do it',
  });
  rejects(skillDraftOutput, {
    name: 'Draft', description: 'Outline', inputHint: 'Brief', instructions: 'x'.repeat(4001),
  });
  rejects(skillDraftOutput, {
    name: 'Draft\nName', description: 'Outline', inputHint: 'Brief', instructions: 'Do it',
  });
  rejects(skillDraftOutput, {
    name: 'Draft', description: 'Outline\u0000', inputHint: 'Brief', instructions: 'Do it',
  });
  rejects(skillDraftOutput, {
    name: '', description: 'Outline', inputHint: 'Brief', instructions: 'Do it',
  });
});
