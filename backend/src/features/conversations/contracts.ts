export type TurnStatus = 'queued' | 'generating' | 'completed' | 'failed';

export type ConversationSummary = { id: string; title: string; updatedAt: string };
export type TurnIds = { turnId: string; userMessageId: string; assistantMessageId: string };
export type TurnInput = { content: string; modelId: string };
export type HistoryMessage = { role: 'user' | 'assistant'; content: string };
export type TurnEvent = Pick<TurnIds, 'turnId' | 'assistantMessageId'> & { conversationId: string };
export type QueuedTurn = TurnIds & {
  conversationId: string;
  accountId: string;
  modelId: string;
  configVersionId: string | null;
  requestId: string;
};

export type GenerationError = { code: string; message: string };

export const invalidRequest = () => new AppError(400, 'INVALID_REQUEST', 'Invalid request');
export const invalidPostgresText = /[\u0000\uD800-\uDFFF]/u;

export const MAX_RUNTIME_BODY_BYTES = 128 * 1024;

export function runtimeBody(turn: Pick<QueuedTurn, 'modelId' | 'configVersionId'>, messages: HistoryMessage[]) {
  const { modelId, configVersionId } = turn;
  return JSON.stringify({ modelId, messages, ...(configVersionId === null ? {} : { configVersionId }) });
}
import { AppError } from '../../errors.js';

