import { z } from 'zod';
import { thinkingEffort, thinkingMode } from './thinking.js';

export const modelIdSegment = /^[A-Za-z0-9._-]{1,128}$/;
export const modelId = z.string().regex(/^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/);
export const configVersionId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const promptVersion = z.string().regex(/^[0-9a-f]{64}$/);
export const contextRequest = z.strictObject({ modelId, configVersionId: configVersionId.optional(), promptVersion });

export const streamRequest = z.strictObject({
  modelId,
  configVersionId: configVersionId.optional(),
  promptVersion: promptVersion.optional(),
  webEnabled: z.boolean().optional(),
  thinkingMode: thinkingMode.optional(),
  thinkingEffort: thinkingEffort.optional(),
  intent: z.enum(['chat', 'attachment', 'search', 'read']).optional(),
  messages: z.array(z.strictObject({
    role: z.enum(['user', 'assistant']),
    content: z.string().refine((text) => text.trim().length > 0),
  })).min(1).max(50).refine((messages) => messages.at(-1)?.role === 'user'),
});
export const summaryRequest = contextRequest.extend({
  content: z.string().min(1),
  maxOutputTokens: z.number().int().positive(),
});
export const titleRequest = contextRequest.extend({
  defaultPromptVersion: promptVersion,
  content: z.string().min(1),
});

export type ChatMessage = z.infer<typeof streamRequest>['messages'][number];
export type Usage = { inputTokens: number; outputTokens: number };

const errors = {
  INVALID_REQUEST: [400, '请求格式无效'],
  UNAUTHENTICATED: [401, '身份验证失败'],
  MODEL_NOT_FOUND: [404, '模型不可用'],
  PAYLOAD_TOO_LARGE: [413, '请求体超过大小限制'],
  UPSTREAM_ERROR: [502, '模型暂时不可用'],
  UPSTREAM_TIMEOUT: [504, '模型调用超时'],
  INPUT_TOO_SHORT: [422, '模型要求更长的输入，请补充问题细节，或切换模型。'],
} as const;

export type ErrorCode = keyof typeof errors;
export type UpstreamErrorCode = Extract<ErrorCode, 'UPSTREAM_ERROR' | 'UPSTREAM_TIMEOUT' | 'INPUT_TOO_SHORT'>;

export function apiError(code: ErrorCode, requestId: string) {
  return { code, message: errors[code][1], requestId };
}

export function errorResponse(code: ErrorCode, requestId: string) {
  return Response.json({ error: apiError(code, requestId) }, {
    status: errors[code][0],
    headers: { 'X-Request-Id': requestId, 'Cache-Control': 'no-store' },
  });
}

export function upstreamErrorCode(error: unknown, deadline: AbortSignal, minimum = 0): UpstreamErrorCode {
  if (deadline.aborted) return 'UPSTREAM_TIMEOUT';
  const timeoutCodes = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (minimum > 0 && Reflect.get(error, 'statusCode') === 400) {
      const body = String(Reflect.get(error, 'responseBody') ?? '').slice(0, 8192);
      const detail = error.message + ' ' + body;
      if (/token/i.test(detail) && /at least|minimum|min[_ -]?tokens|too short|最少|至少/i.test(detail)) {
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
