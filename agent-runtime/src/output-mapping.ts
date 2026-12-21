import { z } from 'zod';
import { tableMappingSpecJSONSchema } from './table-mapping-schema.js';

// Structural MappingSpec schema generated from table-worker/app/spec.py MappingSpec.
// Business rules (alias uniqueness, row ordering, source bindings) and dry-run
// validation remain authoritative in table-worker.
export const tableMappingSpec = z.fromJSONSchema(
  tableMappingSpecJSONSchema as Parameters<typeof z.fromJSONSchema>[0],
);

const clarificationId = /^[a-z][a-z0-9_]{0,39}$/;
const clarificationText = (max: number) => z.string().refine(
  (text) => text.trim() !== '' && !text.includes('\0') && text.length <= max,
);

const clarificationOption = z.strictObject({
  id: z.string().regex(clarificationId),
  label: clarificationText(160),
});

const clarificationQuestion = z.strictObject({
  id: z.string().regex(clarificationId),
  prompt: clarificationText(240),
  options: z.array(clarificationOption).max(5).optional(),
  recommended: z.string().regex(clarificationId).optional(),
  recommendationReason: clarificationText(160).optional(),
  required: z.boolean(),
});

const clarificationOutput = z.strictObject({
  clarify: z.literal(true),
  questions: z.array(clarificationQuestion).min(1).max(4),
});

// table_mapping asks for clarify=false, while table_repair omits clarify on submit.
const submissionOutput = z.strictObject({
  clarify: z.literal(false).optional(),
  summary: z.string().refine((text) => text.trim() !== ''),
  outputFilename: z.string().refine((text) => text.trim() !== ''),
  mappingSpec: tableMappingSpec,
});

export const tableMappingOutput = z.union([clarificationOutput, submissionOutput]);
export type TableMappingOutput = z.infer<typeof tableMappingOutput>;
