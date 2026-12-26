import { z } from 'zod';
import { agentOutputRequest, agentOutputSchema } from './output-agent.js';
import { desktopIntentOutput, documentFactsOutput, emailBatchSummaryOutput, emailPlanOutput, intentOutput, researchPlanOutput, scheduleDraftOutput } from './output-auxiliary.js';
import { rangeReviewOutput, skillDraftOutput, workbookOutput } from './output-deliverables.js';
import { tableMappingOutput } from './output-mapping.js';
import type { OutputContract } from './model-output.js';

const stringList = z.array(z.string());
export const followUpOutput = z.strictObject({ questions: stringList.max(24) });
export const ocrOutput = z.strictObject({ text: z.string().trim().min(1).max(16_000).refine((s) => !s.includes('\0')) });
const streamOutputId = z.enum(['export_workbook', 'export_range_review', 'skill_draft']);
export const analysisOutputId = z.enum(['research_plan', 'document_facts', 'table_mapping', 'table_repair', 'email_plan', 'email_batch_summary']);
export const streamOutputRequest = z.union([agentOutputRequest, z.strictObject({ id: streamOutputId })]);

const registry = {
  intent: intentOutput,
  desktop_intent: desktopIntentOutput,
  schedule_draft: scheduleDraftOutput,
  export_workbook: workbookOutput,
  export_range_review: rangeReviewOutput,
  skill_draft: skillDraftOutput,
  context_summary: z.strictObject({ goals: stringList, constraints: stringList, facts: stringList, decisions: stringList, todos: stringList }),
  follow_up_questions: followUpOutput,
  ocr: ocrOutput,
  research_plan: researchPlanOutput,
  document_facts: documentFactsOutput,
  table_mapping: tableMappingOutput,
  table_repair: tableMappingOutput,
  email_plan: emailPlanOutput,
  email_batch_summary: emailBatchSummaryOutput,
} satisfies Record<string, z.ZodType>;

export function fixedOutput(id: keyof typeof registry): OutputContract {
  return { id, schema: registry[id] };
}

export function streamOutput(request: z.infer<typeof streamOutputRequest>): OutputContract {
  switch (request.id) {
    case 'agent_decision':
    case 'agent_report':
    case 'answer_recovery':
      return { id: request.id, schema: agentOutputSchema(request) };
    default:
      return fixedOutput(request.id);
  }
}
