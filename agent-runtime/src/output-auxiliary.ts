import { z } from 'zod';
import { basicToolOutput, isModelTimeZone, outputText as validText } from './output-tools.js';

const intentRoutes = [
  'none', 'search', 'read', 'search_then_read', 'search_then_read_multiple', 'read_then_search',
  'reuse_snapshot', 'supplement_snapshot', 'refresh_snapshot',
] as const;
const searchRoutes = new Set(['search', 'search_then_read', 'search_then_read_multiple', 'read_then_search']);
const linkRoutes = new Set(['read', 'read_then_search', 'reuse_snapshot', 'supplement_snapshot', 'refresh_snapshot']);
const exportFormats = ['unspecified', 'markdown', 'docx', 'pdf', 'xlsx'] as const;
const clarificationId = /^[a-z][a-z0-9_]{0,39}$/;

// Keep the same limits as the Go validators. Lengths that Go measures in
// Unicode code points use a code-point count; validText follows Go textLength
// (UTF-16 code units, like the existing TypeScript request contracts).
const privateSearchText = /https?:\/\/|www\.|[^\s@]+@[^\s@]+|\b[0-9]{3}[-‐‑–][0-9]{4}\b|\b[0-9]{3}[-‐‑– ][0-9]{3}[-‐‑– ][0-9]{4}\b|\b[0-9]{7,}\b|(?:密码|令牌|api\s*key|password|secret|bearer)\s*[:：=]|\bsk-[a-z0-9_-]{8,}/i;

function codePointLength(value: string) {
  return [...value].length;
}

function evidenceQuery() {
  return z.string().refine((value) => codePointLength(value) <= 256 && !/\p{Cc}/u.test(value));
}

function searchTopic() {
  return z.string().refine((value) => codePointLength(value) <= 128 &&
    !/\p{Cc}/u.test(value) && !privateSearchText.test(value));
}

function searchQuery() {
  return z.string().refine((value) => value.trim().length > 0 && codePointLength(value) <= 128 &&
    !/\p{Cc}/u.test(value) && !privateSearchText.test(value));
}

function uniqueIds(ids: number[]) {
  return new Set(ids).size === ids.length;
}

function jsonObject() {
  return z.record(z.string(), z.unknown());
}

const visionRequest = z.strictObject({
  file: z.number().int().min(1),
  page: z.number().int().min(0),
  mode: z.enum(['inspect', 'chart']),
  ocr: z.boolean(),
});
const visionRequests = z.array(visionRequest).max(6).refine(
  (requests) => new Set(requests.map(({ file, page }) => `${file}:${page}`)).size === requests.length,
);

const clarificationOption = z.strictObject({
  id: z.string().regex(clarificationId),
  label: validText(160),
});
const clarificationQuestion = z.strictObject({
  id: z.string().regex(clarificationId),
  prompt: validText(240),
  options: z.array(clarificationOption).max(5)
    .refine((options) => new Set(options.map(({ id }) => id)).size === options.length)
    .optional(),
  recommended: z.string().regex(clarificationId).optional(),
  recommendationReason: validText(160).optional(),
  required: z.boolean(),
}).refine((question) => question.recommended === undefined
  ? question.recommendationReason === undefined
  : question.recommendationReason !== undefined && Boolean(question.options?.some(({ id }) => id === question.recommended)));
const clarificationQuestions = z.array(clarificationQuestion).max(4)
  .refine((questions) => new Set(questions.map(({ id }) => id)).size === questions.length);

const skillSelection = z.strictObject({
  id: validText(64),
  parameters: z.strictObject({
    sourceIds: z.array(z.number().int().min(1)).max(8).refine(uniqueIds).optional(),
    dimensions: z.array(validText(128)).max(12).optional(),
    continue: z.boolean().optional(),
    focus: evidenceQuery().optional(),
    topic: evidenceQuery().optional(),
  }).optional(),
});

const exportTableRange = z.strictObject({
  attachment: z.number().int().min(1),
  sheet: z.string().max(128).optional(),
  firstRow: z.number().int().min(1).max(1_048_576).optional(),
  lastRow: z.number().int().min(1).max(1_048_576).optional(),
  firstColumn: z.number().int().min(1).max(16_384).optional(),
  lastColumn: z.number().int().min(1).max(16_384).optional(),
}).refine(({ firstRow, lastRow }) => (firstRow === undefined && lastRow === undefined) ||
  (firstRow !== undefined && lastRow !== undefined && lastRow >= firstRow))
  .refine(({ firstColumn, lastColumn }) => (firstColumn === undefined && lastColumn === undefined) ||
    (firstColumn !== undefined && lastColumn !== undefined && lastColumn >= firstColumn));

const intentExport = z.strictObject({
  format: z.enum(exportFormats),
  target: z.enum(['current', 'latest']),
  table: exportTableRange.optional(),
  compose: z.boolean().optional(),
}).refine(({ format, target }) => target === 'current' || format !== 'xlsx')
  .refine(({ format, target, table, compose }) => !compose ||
    (format === 'xlsx' && target === 'current' && table === undefined))
  .refine(({ format, target, table }) => table === undefined || (format === 'xlsx' && target === 'current'));

const mcpCall = z.strictObject({
  name: validText(64),
  args: jsonObject(),
});

export const intentOutput = z.strictObject({
  web: z.enum(intentRoutes),
  attachment: z.boolean(),
  clarify: z.boolean(),
  links: z.array(z.number().int().min(1)).max(3).refine(uniqueIds),
  topic: searchTopic(),
  delegate: z.boolean().optional(),
  attachmentIds: z.array(z.number().int().min(1)).refine(uniqueIds).optional(),
  recallQuery: evidenceQuery().optional(),
  imageSearch: evidenceQuery().optional(),
  messageIds: z.array(z.number().int().min(1)).max(10).refine(uniqueIds).optional(),
  evidenceQuery: evidenceQuery().optional(),
  tools: z.array(basicToolOutput).max(6).optional(),
  vision: visionRequests.optional(),
  skill: skillSelection.optional(),
  export: intentExport.optional(),
  questions: clarificationQuestions.optional(),
  mcp: z.array(mcpCall).max(4).optional(),
  mcpNeeded: z.boolean().optional(),
}).refine((intent) => searchRoutes.has(intent.web) || intent.topic === '')
  .refine((intent) => linkRoutes.has(intent.web) || intent.links.length === 0)
  .refine((intent) => !intent.questions?.length || intent.clarify);
export type IntentOutput = z.infer<typeof intentOutput>;
export const desktopIntentOutput = intentOutput.safeExtend({
  needsLocalWorkspace: z.boolean(),
  listSkills: z.boolean().optional(),
});

// Scheduled task drafts are either a single clarification string or a complete
// draft. Strict schedule variants keep type-specific fields from crossing.
const scheduleTimeZone = z.string().max(80).refine(isModelTimeZone);
const rfc3339 = z.iso.datetime({ offset: true });
const clockText = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const calendarTime = (day: z.ZodNumber) => z.strictObject({ time: clockText, day });

const scheduleSpec = z.union([
  z.strictObject({ type: z.literal('once'), timeZone: scheduleTimeZone, runAt: rfc3339 }),
  z.strictObject({
    type: z.literal('interval'),
    timeZone: scheduleTimeZone,
    intervalSeconds: z.number().int().min(300).max(366 * 86_400),
    anchorAt: rfc3339,
  }),
  z.strictObject({
    type: z.literal('cron'),
    timeZone: scheduleTimeZone,
    expression: z.string().refine((value) => Buffer.byteLength(value) <= 128 &&
      value.trim().split(/\s+/).filter(Boolean).length === 5),
  }),
  z.discriminatedUnion('frequency', [
    z.strictObject({
      type: z.literal('calendar'),
      timeZone: scheduleTimeZone,
      frequency: z.literal('daily'),
      times: z.array(z.strictObject({ time: clockText })).min(1).max(48),
    }),
    z.strictObject({
      type: z.literal('calendar'),
      timeZone: scheduleTimeZone,
      frequency: z.literal('weekly'),
      times: z.array(calendarTime(z.number().int().min(1).max(7))).min(1).max(48),
    }),
    z.strictObject({
      type: z.literal('calendar'),
      timeZone: scheduleTimeZone,
      frequency: z.literal('monthly'),
      times: z.array(calendarTime(z.number().int().min(1).max(31))).min(1).max(48),
    }),
  ]),
]);

export const scheduleDraftOutput = z.union([
  z.strictObject({ clarification: validText(400) }),
  z.strictObject({
    name: validText(120),
    instruction: validText(16 << 10),
    schedule: scheduleSpec,
  }),
]);
export type ScheduleDraftOutput = z.infer<typeof scheduleDraftOutput>;

export const researchPlanOutput = z.strictObject({
  queries: z.array(searchQuery()).min(1).max(3),
});
export type ResearchPlanOutput = z.infer<typeof researchPlanOutput>;

export const documentFactsOutput = z.strictObject({
  facts: z.array(z.strictObject({
    text: validText(1000),
    url: z.string().min(1).refine((value) => !value.includes('\0')),
  })).max(24),
});
export type DocumentFactsOutput = z.infer<typeof documentFactsOutput>;

const emailActions = [
  'list_folders',
  'list_emails',
  'read_emails',
  'summarize_emails',
  'compose',
  'reply',
  'forward',
  'mark_read',
  'mark_unread',
  'archive',
  'delete',
] as const;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const emailPlanOutput = z.strictObject({
  clarify: z.boolean(),
  questions: clarificationQuestions.optional(),
  mailboxId: validText(64).optional(),
  action: z.enum(emailActions).optional(),
  folder: validText(120).optional(),
  targetFolder: validText(120).optional(),
  filter: z.strictObject({
    from: validText(160).optional(),
    to: validText(160).optional(),
    subject: validText(200).optional(),
    query: validText(200).optional(),
    unreadOnly: z.boolean().optional(),
    since: isoDate.optional(),
    before: isoDate.optional(),
    uids: z.array(z.number().int().min(1)).max(50).refine(uniqueIds).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).optional(),
  includeAttachments: z.boolean().optional(),
  summaryFocus: validText(400).optional(),
  compose: z.strictObject({
    to: z.array(validText(254)).max(20).optional(),
    cc: z.array(validText(254)).max(20).optional(),
    bcc: z.array(validText(254)).max(20).optional(),
    subject: validText(300).optional(),
    body: validText(20_000).optional(),
    attachmentIds: z.array(validText(64)).max(20).optional(),
    replyToUid: z.number().int().min(1).optional(),
    forwardUid: z.number().int().min(1).optional(),
    includeOriginalAttachments: z.boolean().optional(),
  }).optional(),
}).refine((plan) => !plan.questions?.length || plan.clarify);
export type EmailPlanOutput = z.infer<typeof emailPlanOutput>;

export const emailBatchSummaryOutput = z.strictObject({
  batchOverview: validText(2000),
  items: z.array(z.strictObject({
    uid: z.number().int().min(1),
    subject: validText(300),
    from: validText(254),
    date: validText(64),
    keyPoints: z.array(validText(500)).max(8),
    actionItems: z.array(validText(400)).max(6).optional(),
    attachmentNotes: validText(500).optional(),
  })).max(30),
  crossCuttingTodos: z.array(validText(400)).max(12).optional(),
});
export type EmailBatchSummaryOutput = z.infer<typeof emailBatchSummaryOutput>;
