import { z } from 'zod';
import { thinkingEffort, thinkingMode } from './thinking.js';
import { ModelOutputError } from './model-output.js';
import { streamOutputRequest } from './output-contracts.js';

export const modelIdSegment = /^[A-Za-z0-9._-]{1,128}$/;
export const modelId = z.string().regex(/^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/);
export const configVersionId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const promptVersion = z.string().regex(/^[0-9a-f]{64}$/);
export const profilePreferences = z.strictObject({
  formOfAddress: z.string().refine((name) => [...name].length <= 40 && !/[^\p{L}\p{M}\p{N} .·・'’‐‑-]/u.test(name)),
  responseStyle: z.enum(['default', 'concise', 'professional', 'detailed', 'casual']),
  replyLanguage: z.enum(['follow', 'zh-CN', 'en']),
  defaultPromptVersion: promptVersion,
});
export type ProfilePreferences = z.infer<typeof profilePreferences>;
const versionedModel = z.strictObject({ modelId, configVersionId: configVersionId.optional(), promptVersion });
export const contextRequest = versionedModel.extend({ preferences: profilePreferences.optional() });

export const streamImage = z.strictObject({
  image: z.string().min(1).max(Math.ceil(4 * 1024 * 1024 * 4 / 3) + 16).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  label: z.string().max(256).optional(),
});
export type StreamImage = z.infer<typeof streamImage>;

const agentStep = z.strictObject({
  kind: z.enum(['decision', 'report']),
  instructions: z.string().trim().min(1).max(16384),
  maxOutputTokens: z.number().int().positive(),
  reportEnvelope: z.literal(true).optional(),
}).refine(({ kind, reportEnvelope }) => !reportEnvelope || kind === 'report');

export const streamRequest = z.strictObject({
  billingAttempt: z.uuid().optional(),
  billingPurpose: z.enum(['unmetered', 'platform', 'metered']).optional(),
  modelId,
  configVersionId: configVersionId.optional(),
  promptVersion: promptVersion.optional(),
  preferences: profilePreferences.optional(),
  webEnabled: z.boolean().optional(),
  conversationId: z.uuid().optional(),
  skillInstructions: z.string().min(1).max(8192).optional(),
  projectInstructions: z.string().min(1).max(24576).optional(),
  thinkingMode: thinkingMode.optional(),
  thinkingEffort: thinkingEffort.optional(),
  intent: z.enum(['chat', 'attachment', 'search', 'read']).optional(),
  images: z.array(streamImage).max(6).optional(),
  agentStep: agentStep.optional(),
  outputContract: streamOutputRequest.optional(),
  messages: z.array(z.strictObject({
    role: z.enum(['user', 'assistant']),
    content: z.string().refine((text) => text.trim().length > 0),
  })).min(1).max(4095).refine((messages) => messages.at(-1)?.role === 'user'),
}).refine(({ preferences, promptVersion }) => !preferences || !!promptVersion)
  .refine(({ agentStep, outputContract, webEnabled }) => {
    if (webEnabled && (agentStep || outputContract)) return false;
    if (!outputContract) return true; // Compatibility during a rolling Go/Runtime upgrade.
    switch (outputContract.id) {
      case 'agent_decision':
      case 'answer_recovery':
        return agentStep?.kind === 'decision';
      case 'agent_report':
        return agentStep?.kind === 'report' && agentStep.reportEnvelope === true;
      default:
        return !agentStep;
    }
  });
export const summaryRequest = versionedModel.extend({
  content: z.string().min(1),
  maxOutputTokens: z.number().int().positive(),
});
export const titleRequest = versionedModel.extend({
  defaultPromptVersion: promptVersion,
  content: z.string().min(1),
});

export const followUpRequest = versionedModel.extend({
  defaultPromptVersion: promptVersion,
  question: z.string().max(2000).refine((text) => [...text].length <= 1000),
  answer: z.string().min(1).max(8000).refine((text) => [...text].length <= 4000),
});

export type ChatMessage = z.infer<typeof streamRequest>['messages'][number];
export type Usage = { inputTokens?: number; outputTokens?: number; cacheHitTokens?: number; cacheMissTokens?: number; cacheWriteTokens?: number };

const errors = {
  INVALID_REQUEST: [400, '请求格式无效'],
  UNAUTHENTICATED: [401, '身份验证失败'],
  MODEL_NOT_FOUND: [404, '模型不可用'],
  PAYLOAD_TOO_LARGE: [413, '请求体超过大小限制'],
  UPSTREAM_ERROR: [502, '模型暂时不可用'],
  MODEL_OUTPUT_INVALID: [502, '模型输出不符合要求。'],
  MODEL_OUTPUT_INCOMPLETE: [502, '模型输出未完成。'],
  MODEL_FORMAT_REJECTED: [502, '模型供应商未接受指定的输出格式。'],
  UPSTREAM_TIMEOUT: [504, '模型调用超时'],
  CONTEXT_LIMIT: [422, '当前输入超出模型窗口，请缩短消息或切换模型。'],
  INPUT_TOO_SHORT: [422, '模型要求更长的输入，请补充问题细节，或切换模型。'],
} as const;

export type ErrorCode = keyof typeof errors;
export type UpstreamErrorCode = Extract<ErrorCode, `UPSTREAM_${string}` | `MODEL_OUTPUT_${string}` | 'MODEL_FORMAT_REJECTED' | 'INPUT_TOO_SHORT' | 'CONTEXT_LIMIT'>;

export function apiError(code: ErrorCode, requestId: string) {
  return { code, message: errors[code][1], requestId };
}

export function errorResponse(code: ErrorCode, requestId: string) {
  return Response.json({ error: apiError(code, requestId) }, {
    status: errors[code][0],
    headers: { 'X-Request-Id': requestId, 'Cache-Control': 'no-store' },
  });
}

export function upstreamErrorCode(error: unknown, deadline: AbortSignal, minimum = 0, hasFormat = false): UpstreamErrorCode {
  if (deadline.aborted) return 'UPSTREAM_TIMEOUT';
  const timeoutCodes = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof ModelOutputError) return error.code;
    if ([400, 413, 422].includes(Number(Reflect.get(error, 'statusCode')))) {
      const body = String(Reflect.get(error, 'responseBody') ?? '').slice(0, 8192);
      const detail = error.message + ' ' + body;
      if (hasFormat && /response_format|text\.format|json_schema/i.test(detail) &&
          /invalid|unsupported|not support|not allowed|not permitted|unknown|unrecognized|not available/i.test(detail)) {
        return 'MODEL_FORMAT_REJECTED';
      }
      if (/context_length_exceeded|maximum context length|context (?:window|length).{0,100}(?:exceed|limit|maximum)|(?:exceed|beyond).{0,60}(?:context|token limit)/i.test(detail)) {
        return 'CONTEXT_LIMIT';
      }
      if (minimum > 0 && /token/i.test(detail) && /at least|minimum|min[_ -]?tokens|too short|最少|至少/i.test(detail)) {
        return 'INPUT_TOO_SHORT';
      }
    }
    if (error.name === 'TimeoutError' || timeoutCodes.has(String(Reflect.get(error, 'code')))) {
      return 'UPSTREAM_TIMEOUT';
    }
    seen.add(error);
    error = error.cause;
  }
  return 'UPSTREAM_ERROR';
}
