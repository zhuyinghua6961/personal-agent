import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import {
  documentFactsOutput, emailBatchSummaryOutput, emailPlanOutput, intentOutput, researchPlanOutput, scheduleDraftOutput,
} from '../src/output-auxiliary.js';

const baseIntent = { web: 'none', attachment: false, clarify: false, links: [], topic: '' };

const validTools = [
  { name: 'calculator', args: { expression: '199.90 * 3 * 0.85', scale: 2 } },
  { name: 'current_time', args: { zone: 'UTC' } },
  { name: 'date_add', args: { date: '2026-12-06', zone: 'Asia/Shanghai', days: 1 } },
  { name: 'date_diff', args: { start: 'today', end: '2026-12-06', zone: 'UTC' } },
  { name: 'timezone_convert', args: { date: '2026-12-06', time: '09:00', from: 'Asia/Shanghai', to: 'UTC' } },
  { name: 'table_read', args: { range: { file: 1, start: 2, end: 4 }, columns: ['SKU'] } },
  { name: 'table_filter', args: { range: { file: 1, start: 2, end: 4 }, columns: ['SKU'], filter: { column: 'SKU', operator: 'eq', value: 'A1' } } },
  { name: 'table_group', args: { range: { file: 1, start: 2, end: 4, sheet: 'Orders' }, key: 'SKU', amount: 'Quantity', filters: [{ column: 'SKU', operator: 'blank', value: '' }], uniqueBy: 'Order' } },
  { name: 'table_reconcile', args: { left: { file: 1, start: 2, end: 4 }, right: { file: 2, start: 2, end: 4 }, leftKey: 'SKU', rightKey: 'SKU', leftAmount: 'Quantity', rightAmount: 'Stock' } },
];

function accepts(schema: z.ZodType, value: unknown) {
  assert.equal(schema.safeParse(value).success, true, JSON.stringify(value));
}

function rejects(schema: z.ZodType, value: unknown) {
  assert.equal(schema.safeParse(value).success, false, JSON.stringify(value));
}

test('intent output accepts minimal and full documented responses', () => {
  accepts(intentOutput, baseIntent);
  accepts(intentOutput, {
    ...baseIntent,
    web: 'read_then_search',
    attachment: true,
    clarify: false,
    links: [1, 2],
    topic: '广州 馆藏 2026–2027',
    delegate: true,
    attachmentIds: [1, 2],
    recallQuery: '东侧 备用发票',
    imageSearch: '红色圆圈标记',
    messageIds: [1, 2],
    evidenceQuery: '数据集 dataset benchmark corpus',
    tools: validTools.slice(0, 6),
    vision: [{ file: 1, page: 0, mode: 'inspect', ocr: false }],
    skill: { id: 'research-brief', parameters: { sourceIds: [1], dimensions: ['scope', 'dates'], continue: false, focus: '', topic: '广州 馆藏' } },
    export: { format: 'xlsx', target: 'current', compose: true },
    mcp: [{ name: 'mcp_1', args: { id: '0007' } }],
    mcpNeeded: false,
  });
  accepts(intentOutput, { ...baseIntent, web: 'reuse_snapshot', links: [3] });
  accepts(intentOutput, { ...baseIntent, clarify: true, questions: [{
    id: 'target_sheet', prompt: 'Which sheet should receive the rows?', required: true,
    options: [{ id: 'orders', label: 'Orders' }, { id: 'refunds', label: 'Refund rows' }],
    recommended: 'orders', recommendationReason: 'Matches the sheet name',
  }] });
  accepts(intentOutput, { ...baseIntent, web: 'read_then_search', links: [1] });
  for (const tool of validTools) accepts(intentOutput, { ...baseIntent, tools: [tool] });
});

test('intent output rejects missing, null and unknown top-level fields', () => {
  for (const field of ['web', 'attachment', 'clarify', 'links', 'topic']) {
    const value = { ...baseIntent } as Record<string, unknown>;
    delete value[field];
    rejects(intentOutput, value);
  }
  rejects(intentOutput, { ...baseIntent, topic: null });
  rejects(intentOutput, { ...baseIntent, tools: null });
  rejects(intentOutput, { ...baseIntent, export: null });
  rejects(intentOutput, { ...baseIntent, url: 'https://example.org' });
  rejects(intentOutput, { ...baseIntent, web: 'browse' });
  rejects(intentOutput, { ...baseIntent, attachment: 'false' });
  rejects(intentOutput, { ...baseIntent, links: ['1'] });
});

test('intent output validates topic and link routing constraints', () => {
  rejects(intentOutput, { ...baseIntent, topic: 'x' });
  rejects(intentOutput, { ...baseIntent, web: 'none', links: [1] });
  rejects(intentOutput, { ...baseIntent, web: 'search', links: [1], topic: 'query' });
  rejects(intentOutput, { ...baseIntent, web: 'search', topic: '馆'.repeat(129) });
  accepts(intentOutput, { ...baseIntent, web: 'search', topic: '馆'.repeat(128) });
  rejects(intentOutput, { ...baseIntent, web: 'search', topic: '广州 馆藏 555-0107' });
  rejects(intentOutput, { ...baseIntent, web: 'search', topic: '广州 https://example.org/a' });
  rejects(intentOutput, { ...baseIntent, web: 'search', topic: 'a@example.org' });
  rejects(intentOutput, { ...baseIntent, web: 'search', topic: 'api key: secret' });
  rejects(intentOutput, { ...baseIntent, web: 'search', topic: '馆\u0007藏' });
  rejects(intentOutput, { ...baseIntent, links: [1, 1] });
  rejects(intentOutput, { ...baseIntent, links: [0] });
  rejects(intentOutput, { ...baseIntent, links: [1, 2, 3, 4] });
});

test('intent output validates tools, vision, skill, export, questions and mcp', () => {
  rejects(intentOutput, { ...baseIntent, tools: Array.from({ length: 7 }, () => validTools[0]) });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'web_search', args: { query: 'x' } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'calculator', args: [] }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'calculator', args: { expression: '1+1', scale: 13 } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'calculator', args: { expression: '10 /* note */ + 2' } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'calculator', args: { expression: '1+1', extra: true } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'date_add', args: { date: 'tomorrow', days: 1 } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'date_add', args: { date: '2026-12-06', months: 12001 } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'timezone_convert', args: { date: '2026-12-06', time: '9:00', to: 'UTC' } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'timezone_convert', args: { date: '2026-12-06', time: '09:00', to: '' } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'table_read', args: { range: { file: 1, start: 2, end: 4 }, columns: [] } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'table_read', args: { range: { file: 1, start: 5, end: 4 }, columns: ['SKU'] } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'table_read', args: { range: { file: 1, start: 2, end: 20002 }, columns: ['SKU'] } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'table_filter', args: { range: { file: 1, start: 2, end: 4 }, columns: ['SKU'] } }] });
  rejects(intentOutput, { ...baseIntent, tools: [{ name: 'table_group', args: { range: { file: 1, start: 2, end: 4 }, key: 'SKU', amount: 'Quantity', filters: Array.from({ length: 7 }, () => ({ column: 'SKU', operator: 'eq', value: 'x' })) } }] });

  rejects(intentOutput, { ...baseIntent, vision: Array.from({ length: 7 }, (_, i) => ({ file: i + 1, page: 0, mode: 'inspect', ocr: false })) });
  rejects(intentOutput, { ...baseIntent, vision: [{ file: 1, page: 0, mode: 'inspect', ocr: false }, { file: 1, page: 0, mode: 'chart', ocr: false }] });
  rejects(intentOutput, { ...baseIntent, vision: [{ file: 1, page: -1, mode: 'inspect', ocr: false }] });
  rejects(intentOutput, { ...baseIntent, vision: [{ file: 1, page: 0, mode: 'ocr', ocr: false }] });
  rejects(intentOutput, { ...baseIntent, vision: [{ file: 1, page: 0, mode: 'inspect' }] });

  accepts(intentOutput, { ...baseIntent, skill: { id: 'table-transform' } });
  rejects(intentOutput, { ...baseIntent, skill: { id: 'research-brief', parameters: { sourceIds: [1, 1] } } });
  rejects(intentOutput, { ...baseIntent, skill: { id: 'research-brief', parameters: { sourceIds: [1, 2, 3, 4, 5, 6, 7, 8, 9] } } });
  rejects(intentOutput, { ...baseIntent, skill: { id: 'research-brief', parameters: { dimensions: [' '] } } });
  rejects(intentOutput, { ...baseIntent, skill: { id: 'research-brief', parameters: { dimensions: Array.from({ length: 13 }, (_, i) => `d${i}`) } } });
  rejects(intentOutput, { ...baseIntent, skill: { id: 'research-brief', parameters: { focus: 'x'.repeat(257) } } });
  rejects(intentOutput, { ...baseIntent, skill: { id: 'research-brief', parameters: { topic: 'a\u0000b' } } });
  rejects(intentOutput, { ...baseIntent, skill: { id: ' ', parameters: {} } });
  rejects(intentOutput, { ...baseIntent, skill: { id: 'research-brief', parameters: { extra: true } } });

  rejects(intentOutput, { ...baseIntent, export: { format: 'zip', target: 'current' } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'pdf', target: 'latest', compose: true } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'xlsx', target: 'latest' } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'xlsx', target: 'current', compose: true, table: { attachment: 1 } } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'pdf', target: 'current', table: { attachment: 1 } } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'xlsx', target: 'current', table: { attachment: 1, firstRow: 2 } } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'xlsx', target: 'current', table: { attachment: 1, firstRow: 3, lastRow: 2 } } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'xlsx', target: 'current', table: { attachment: 1, lastRow: 1_048_577 } } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'xlsx', target: 'current', table: { attachment: 1, lastColumn: 16_385 } } });
  rejects(intentOutput, { ...baseIntent, export: { format: 'xlsx', target: 'current', table: { attachment: 0 } } });
  accepts(intentOutput, { ...baseIntent, export: { format: 'xlsx', target: 'current', table: { attachment: 1, sheet: 'Orders', firstRow: 2, lastRow: 3, firstColumn: 1, lastColumn: 2 } } });
  accepts(intentOutput, { ...baseIntent, export: { format: 'unspecified', target: 'current' } });

  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: 'Why?', required: true }] });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: 'Why?', required: true }, { id: 'q', prompt: 'Again?', required: true }] });
  rejects(intentOutput, { ...baseIntent, questions: Array.from({ length: 5 }, (_, i) => ({ id: `q${i}`, prompt: 'Why?', required: true })) });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'Bad ID', prompt: 'Why?', required: true }] });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: ' ', required: true }] });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: 'Why?', required: true, options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }] });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: 'Why?', required: true, options: [{ id: 'a', label: 'A' }], recommended: 'a' }] });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: 'Why?', required: true, recommended: 'a', recommendationReason: 'Best' }] });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: 'Why?', required: true, recommendationReason: 'Best' }] });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: 'Why?', required: true, options: [{ id: 'a', label: 'A' }], recommended: 'b', recommendationReason: 'Best' }] });
  rejects(intentOutput, { ...baseIntent, questions: [{ id: 'q', prompt: 'Why?', required: true, options: [{ id: 'a', label: 'A' }], recommended: 'a', recommendationReason: ' ' }] });

  rejects(intentOutput, { ...baseIntent, mcp: Array.from({ length: 5 }, () => ({ name: 'mcp_1', args: {} })) });
  rejects(intentOutput, { ...baseIntent, mcp: [{ name: '', args: {} }] });
  rejects(intentOutput, { ...baseIntent, mcp: [{ name: 'mcp_1', args: [] }] });
  rejects(intentOutput, { ...baseIntent, mcp: [{ name: 'mcp_1' }] });

  rejects(intentOutput, { ...baseIntent, evidenceQuery: 'x'.repeat(257) });
  rejects(intentOutput, { ...baseIntent, evidenceQuery: 'a\u0000b' });
  accepts(intentOutput, { ...baseIntent, evidenceQuery: 'x'.repeat(256) });
  rejects(intentOutput, { ...baseIntent, messageIds: [1, 1] });
  rejects(intentOutput, { ...baseIntent, messageIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] });
  rejects(intentOutput, { ...baseIntent, attachmentIds: [0] });
  rejects(intentOutput, { ...baseIntent, attachmentIds: [2, 2] });
});

test('schedule draft output accepts clarification and every schedule type', () => {
  accepts(scheduleDraftOutput, { clarification: '请说明具体执行时间。' });
  accepts(scheduleDraftOutput, {
    name: '晨间简报', instruction: '总结最新行业动态', schedule: { type: 'once', timeZone: 'Asia/Shanghai', runAt: '2026-12-06T09:00:00+08:00' },
  });
  accepts(scheduleDraftOutput, {
    name: 'Intervals', instruction: 'Check status', schedule: { type: 'interval', timeZone: 'UTC', intervalSeconds: 300, anchorAt: '2026-12-06T09:00:00Z' },
  });
  accepts(scheduleDraftOutput, {
    name: 'Cron', instruction: 'Run report', schedule: { type: 'cron', timeZone: 'America/New_York', expression: '30 1 * * 1-5' },
  });
  accepts(scheduleDraftOutput, {
    name: 'Daily', instruction: 'Run daily', schedule: { type: 'calendar', timeZone: 'Asia/Shanghai', frequency: 'daily', times: [{ time: '08:00' }, { time: '17:30' }] },
  });
  accepts(scheduleDraftOutput, {
    name: 'Weekly', instruction: 'Run weekly', schedule: { type: 'calendar', timeZone: 'Asia/Shanghai', frequency: 'weekly', times: [{ time: '09:00', day: 1 }, { time: '17:00', day: 7 }] },
  });
  accepts(scheduleDraftOutput, {
    name: 'Monthly', instruction: 'Run monthly', schedule: { type: 'calendar', timeZone: 'UTC', frequency: 'monthly', times: [{ time: '09:00', day: 31 }] },
  });
});

test('schedule draft output rejects mixed, incomplete and type-mismatched shapes', () => {
  const daily = { name: 'Daily', instruction: 'Run daily', schedule: { type: 'calendar', timeZone: 'UTC', frequency: 'daily', times: [{ time: '08:00' }] } };
  rejects(scheduleDraftOutput, { ...daily, clarification: 'Also clarify' });
  rejects(scheduleDraftOutput, { name: 'Only name' });
  rejects(scheduleDraftOutput, { clarification: ' ' });
  rejects(scheduleDraftOutput, { clarification: '说明', extra: true });
  rejects(scheduleDraftOutput, { ...daily, extra: true });
  rejects(scheduleDraftOutput, { ...daily, name: 'x'.repeat(121) });
  rejects(scheduleDraftOutput, { ...daily, instruction: 'x'.repeat(16385) });
  rejects(scheduleDraftOutput, { clarification: 'x'.repeat(401) });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, timeZone: '' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, timeZone: 'Local' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, timeZone: 'Not/AZone' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, timeZone: '+08:00' } });

  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'once', timeZone: 'UTC' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'once', timeZone: 'UTC', runAt: '2026-12-06T09:00:00' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'once', timeZone: 'UTC', runAt: '2026-12-06T09:00:00Z', expression: '0 9 * * *' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'interval', timeZone: 'UTC', intervalSeconds: 299, anchorAt: '2026-12-06T09:00:00Z' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'interval', timeZone: 'UTC', intervalSeconds: 366 * 86_400 + 1, anchorAt: '2026-12-06T09:00:00Z' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'interval', timeZone: 'UTC', intervalSeconds: 300 } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'cron', timeZone: 'UTC', expression: '0 9 * *' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'cron', timeZone: 'UTC', expression: 'x'.repeat(130) } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { type: 'cron', timeZone: 'UTC', expression: '0 9 * * *', runAt: '2026-12-06T09:00:00Z' } });

  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, frequency: 'yearly' } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, times: [] } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, times: [{ time: '8:00' }] } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, times: [{ time: '24:00' }] } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, times: [{ time: '08:00', day: 1 }] } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, frequency: 'weekly', times: [{ time: '08:00' }] } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, frequency: 'weekly', times: [{ time: '08:00', day: 8 }] } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, frequency: 'monthly', times: [{ time: '08:00', day: 0 }] } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, frequency: 'monthly', times: [{ time: '08:00', day: 32 }] } });
  rejects(scheduleDraftOutput, { ...daily, schedule: { ...daily.schedule, times: Array.from({ length: 49 }, () => ({ time: '08:00' })) } });
});

test('research plan output requires one to three safe public queries', () => {
  accepts(researchPlanOutput, { queries: ['公共交通 官方公告'] });
  accepts(researchPlanOutput, { queries: ['a', 'b', 'c'] });
  accepts(researchPlanOutput, { queries: ['馆'.repeat(128)] });
  rejects(researchPlanOutput, {});
  rejects(researchPlanOutput, { queries: [] });
  rejects(researchPlanOutput, { queries: ['a', 'b', 'c', 'd'] });
  rejects(researchPlanOutput, { queries: ['a'], extra: true });
  rejects(researchPlanOutput, { queries: [''] });
  rejects(researchPlanOutput, { queries: ['   '] });
  rejects(researchPlanOutput, { queries: ['馆'.repeat(129)] });
  rejects(researchPlanOutput, { queries: ['https://example.org/a'] });
  rejects(researchPlanOutput, { queries: ['user@example.org'] });
  rejects(researchPlanOutput, { queries: ['555-0107'] });
  rejects(researchPlanOutput, { queries: ['password: secret'] });
  rejects(researchPlanOutput, { queries: ['a\u0007b'] });
  rejects(researchPlanOutput, { queries: [1] });
  rejects(researchPlanOutput, { queries: null });
});

test('document facts output supports empty batches and rejects malformed facts', () => {
  accepts(documentFactsOutput, { facts: [] });
  accepts(documentFactsOutput, { facts: [{ text: 'The contract term is 12 months.', url: '/?conversation=c&attachment=a' }] });
  accepts(documentFactsOutput, { facts: Array.from({ length: 24 }, (_, i) => ({ text: `Fact ${i}`, url: `/source/${i}` })) });
  rejects(documentFactsOutput, {});
  rejects(documentFactsOutput, { facts: null });
  rejects(documentFactsOutput, { facts: [{ text: 'Fact', url: '/source' }], extra: true });
  rejects(documentFactsOutput, { facts: Array.from({ length: 25 }, (_, i) => ({ text: `Fact ${i}`, url: `/source/${i}` })) });
  rejects(documentFactsOutput, { facts: [{ text: ' ', url: '/source' }] });
  rejects(documentFactsOutput, { facts: [{ text: 'x'.repeat(1001), url: '/source' }] });
  rejects(documentFactsOutput, { facts: [{ text: 'a\u0000b', url: '/source' }] });
  rejects(documentFactsOutput, { facts: [{ text: 'Fact', url: '' }] });
  rejects(documentFactsOutput, { facts: [{ text: 'Fact' }] });
  rejects(documentFactsOutput, { facts: [{ url: '/source' }] });
  rejects(documentFactsOutput, { facts: [{ text: 'Fact', url: '/source', extra: true }] });
});

test('email plan and batch summary outputs validate actions and reject unknown fields', () => {
  accepts(emailPlanOutput, {
    clarify: false,
    mailboxId: '11111111-1111-4111-8111-111111111111',
    action: 'summarize_emails',
    folder: 'INBOX',
    filter: { unreadOnly: true, since: '2026-12-01', limit: 20 },
    includeAttachments: true,
    summaryFocus: '提炼本周项目进度与待办',
  });
  accepts(emailPlanOutput, {
    clarify: false,
    action: 'compose',
    compose: {
      to: ['bob@example.com'],
      subject: '周报',
      body: '附件是本周周报。',
      attachmentIds: ['22222222-2222-4222-8222-222222222222'],
    },
  });
  accepts(emailPlanOutput, {
    clarify: true,
    questions: [{ id: 'mailbox', prompt: '请选择要操作的邮箱', required: true, options: [{ id: 'work', label: '工作邮箱' }] }],
  });
  rejects(emailPlanOutput, { clarify: false, action: 'send_now' });
  rejects(emailPlanOutput, { clarify: false, action: 'list_emails', filter: { since: 'yesterday' } });
  rejects(emailPlanOutput, { clarify: false, action: 'list_emails', extra: true });

  accepts(emailBatchSummaryOutput, {
    batchOverview: '本批共 10 封邮件，主要涉及 Q4 预算审批与发版安排。',
    items: [{
      uid: 101,
      subject: 'Q4 预算确认',
      from: 'finance@example.com',
      date: '2026-12-22T09:00:00Z',
      keyPoints: ['总预算 120 万已通过'],
      actionItems: ['周五前回复确认签字'],
      attachmentNotes: '附 budget.xlsx',
    }],
    crossCuttingTodos: ['汇总预算并答复财务'],
  });
  rejects(emailBatchSummaryOutput, { batchOverview: '', items: [] });
  rejects(emailBatchSummaryOutput, { batchOverview: 'ok', items: [{ uid: 0, subject: 'x', from: 'a', date: 'd', keyPoints: [] }] });
});

test('all auxiliary contracts convert to provider JSON schema', () => {
  for (const schema of [intentOutput, scheduleDraftOutput, researchPlanOutput, documentFactsOutput, emailPlanOutput, emailBatchSummaryOutput]) {
    const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
    assert.equal(typeof json, 'object');
    assert.equal(json !== null, true);
  }
});
