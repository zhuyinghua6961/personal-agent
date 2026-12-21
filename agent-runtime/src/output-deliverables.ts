import { z } from 'zod';

// Limits mirrored by the Go workbook writer (document_export_render.go).
const maxWorkbookSheets = 8;
const maxWorkbookColumns = 16384;
const maxWorkbookCells = 50000;
const maxCellRunes = 32767;
const minExcelDateYear = 1900;
const maxExcelDateYear = 9999;
const minNormalFloat = 2.2250738585072014e-308;
const maxNumberDigits = 15;

// Skill draft limits mirrored by skillDraft.valid() in skill_marketplace.go.
const maxSkillName = 48;
const maxSkillDescription = 240;
const maxSkillInputHint = 240;
const maxSkillInstructions = 4000;
const maxSkillQuestion = 600;

function isWellFormed(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function validWorkbookText(text: string, maxRunes: number): boolean {
  return !text.includes('\0') && isWellFormed(text) && [...text].length <= maxRunes;
}

function validSheetName(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed === '' || trimmed.length > 31) return false;
  if (trimmed.startsWith("'") || trimmed.endsWith("'")) return false;
  return !/[:\\/?*\[\]]/.test(trimmed);
}

const workbookTitle = z.string().refine((text) => text.trim() !== '' && !text.includes('\0') && isWellFormed(text));

const workbookText = z.string().refine((text) => validWorkbookText(text, maxCellRunes));

function workbookNumberDigits(value: number): number {
  const mantissa = Math.abs(value).toString().toLowerCase().split('e', 1)[0].replace('.', '');
  return mantissa.replace(/0+$/, '').length;
}

const workbookNumber = z.number()
  .refine((value) => Number.isFinite(value))
  .refine((value) => value === 0 || Math.abs(value) >= minNormalFloat)
  .refine((value) => workbookNumberDigits(value) <= maxNumberDigits);

const workbookDate = z.iso.date().refine((value) => {
  const year = Number(value.slice(0, 4));
  return year >= minExcelDateYear && year <= maxExcelDateYear;
});

// A cell is null or exactly one of the typed value forms. Formula-like text is
// intentionally part of text and must stay plain text in the Go writer.
const workbookCell = z.union([
  z.null(),
  z.strictObject({ text: workbookText }),
  z.strictObject({ number: workbookNumber }),
  z.strictObject({ boolean: z.boolean() }),
  z.strictObject({ date: workbookDate }),
]);

const workbookSheet = z.strictObject({
  name: z.string().refine(validSheetName),
  headers: z.array(workbookText).min(1).max(maxWorkbookColumns),
  rows: z.array(z.array(workbookCell)),
}).refine((sheet) => Array.isArray(sheet.rows) && Array.isArray(sheet.headers) &&
  sheet.rows.every((row) => Array.isArray(row) && row.length === sheet.headers.length))
  .refine((sheet) => Array.isArray(sheet.rows) && Array.isArray(sheet.headers) &&
    sheet.headers.length * (sheet.rows.length + 1) <= maxWorkbookCells);

function validWorkbookSheets(sheets: unknown): boolean {
  if (!Array.isArray(sheets)) return false;
  let cells = 0;
  const names: string[] = [];
  for (const sheet of sheets as Array<z.infer<typeof workbookSheet>>) {
    if (!sheet || typeof sheet.name !== 'string' || !Array.isArray(sheet.headers) || !Array.isArray(sheet.rows)) return false;
    const normalized = sheet.name.trim().toLowerCase();
    if (names.includes(normalized)) return false;
    names.push(normalized);
    cells += sheet.headers.length * (sheet.rows.length + 1);
  }
  return cells <= maxWorkbookCells;
}

// Title is optional to match the Go workbookSpec decoder; when supplied it
// must be a non-empty, well-formed string.
export const workbookOutput = z.strictObject({
  title: workbookTitle.optional(),
  sheets: z.array(workbookSheet).min(1).max(maxWorkbookSheets),
}).refine((workbook) => validWorkbookSheets(workbook.sheets));

// Range review appends exactly one reconciliation sheet to the already copied
// source range, so the model must supply one non-empty data sheet.
export const rangeReviewOutput = z.strictObject({
  title: workbookTitle.optional(),
  sheets: z.array(workbookSheet).length(1),
}).refine((workbook) => validWorkbookSheets(workbook.sheets) &&
  Array.isArray(workbook.sheets) && workbook.sheets.length === 1 &&
  Array.isArray(workbook.sheets[0]?.rows) && workbook.sheets[0].rows.length > 0);

function skillText(max: number, options: { name?: boolean } = {}) {
  return z.string().refine((text) => {
    const trimmed = text.trim();
    if (trimmed === '' || text.includes('\0') || trimmed.length > max) return false;
    return !options.name || !/\p{Cc}/u.test(trimmed);
  });
}

const skillClarification = z.strictObject({
  question: z.string().refine((text) => text.trim() !== '' && !text.includes('\0') && text.length <= maxSkillQuestion),
});

const skillDraft = z.strictObject({
  name: skillText(maxSkillName, { name: true }),
  description: skillText(maxSkillDescription),
  inputHint: skillText(maxSkillInputHint),
  instructions: skillText(maxSkillInstructions),
});

// Clarification and a complete draft are exclusive alternatives. Strict
// objects reject mixing question with draft fields or adding unknown keys.
export const skillDraftOutput = z.union([skillClarification, skillDraft]);
