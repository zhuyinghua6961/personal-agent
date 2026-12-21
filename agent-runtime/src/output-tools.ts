import { z } from 'zod';

export function outputText(max: number) {
  return z.string().max(max).refine((value) => value.trim().length > 0 && !value.includes('\0'));
}

export function isModelTimeZone(value: string) {
  if (value === 'UTC') return true;
  if (value === 'Local' || value.length > 80 || value.includes('..') ||
      !/^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const zone = z.string().max(80).refine((value) => value === '' || isModelTimeZone(value));
const date = z.union([z.literal('today'), z.iso.date().refine((value) => !value.startsWith('0000'))]);
const column = outputText(256);
const columns = z.array(column).min(1).max(12);
const range = z.strictObject({
  file: z.number().int().min(1),
  sheet: z.string().max(128).optional(),
  start: z.number().int().min(1).max(10_000_000),
  end: z.number().int().min(1).max(10_000_000),
}).refine(({ start, end }) => end >= start && end - start < 20_000);
const filter = z.strictObject({
  column,
  operator: z.enum(['eq', 'contains', 'gt', 'gte', 'lt', 'lte', 'blank']),
  value: z.string().max(256),
});

// Shared by the Intent and Agent decision contracts. Go still resolves actual
// files/columns and applies the tool's authorization and execution rules.
export const basicToolBranches = [
  z.strictObject({ name: z.literal('calculator'), args: z.strictObject({
    expression: outputText(256).refine((value) => !value.includes('/*') && !value.includes('//')),
    scale: z.number().int().min(0).max(12).optional(),
  }) }),
  z.strictObject({ name: z.literal('current_time'), args: z.strictObject({ zone: zone.optional() }) }),
  z.strictObject({ name: z.literal('date_add'), args: z.strictObject({
    date, zone: zone.optional(),
    days: z.number().int().min(-365_000).max(365_000).optional(),
    months: z.number().int().min(-12_000).max(12_000).optional(),
    years: z.number().int().min(-1_000).max(1_000).optional(),
  }) }),
  z.strictObject({ name: z.literal('date_diff'), args: z.strictObject({ start: date, end: date, zone: zone.optional() }) }),
  z.strictObject({ name: z.literal('timezone_convert'), args: z.strictObject({
    date, time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/),
    from: zone.optional(), to: z.string().refine(isModelTimeZone), occurrence: z.enum(['earlier', 'later']).optional(),
  }) }),
  z.strictObject({ name: z.literal('table_read'), args: z.strictObject({ range, columns }) }),
  z.strictObject({ name: z.literal('table_filter'), args: z.strictObject({ range, columns, filter }) }),
  z.strictObject({ name: z.literal('table_group'), args: z.strictObject({
    range, key: column, amount: column, filters: z.array(filter).max(6).optional(), uniqueBy: column.optional(),
  }) }),
  z.strictObject({ name: z.literal('table_reconcile'), args: z.strictObject({
    left: range, right: range, leftKey: column, rightKey: column, leftAmount: column, rightAmount: column,
  }) }),
] as const;

export const basicToolOutput = z.discriminatedUnion('name', basicToolBranches);
