import { HTTPException } from 'hono/http-exception'
import type { Context, ErrorHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { BackendEnv } from './routes.js'

export class AppError extends Error {
  constructor(
    public readonly status: ContentfulStatusCode,
    public readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export function errorResponse(c: Context<BackendEnv>, error: AppError) {
  if (error.status === 401) c.header('WWW-Authenticate', 'Bearer')
  return c.json({ error: { code: error.code, message: error.message, requestId: c.get('requestId') } }, error.status)
}

const httpErrors: Partial<Record<ContentfulStatusCode, [string, string]>> = {
  400: ['INVALID_REQUEST', 'Invalid request'],
  401: ['UNAUTHENTICATED', 'A valid access token is required'],
  403: ['FORBIDDEN', 'Access is forbidden'],
  404: ['NOT_FOUND', 'Route not found'],
  405: ['METHOD_NOT_ALLOWED', 'Method not allowed'],
  413: ['PAYLOAD_TOO_LARGE', 'Request body is too large'],
  415: ['UNSUPPORTED_MEDIA_TYPE', 'Unsupported media type'],
  429: ['TOO_MANY_REQUESTS', 'Too many requests'],
}

export const handleError: ErrorHandler<BackendEnv> = (error, c) => {
  if (error instanceof AppError) return errorResponse(c, error)
  if (error instanceof HTTPException) {
    const [code, message] = httpErrors[error.status] ?? (error.status < 500
      ? ['INVALID_REQUEST', 'Invalid request']
      : ['INTERNAL_ERROR', 'Internal server error'])
    for (const name of ['Allow', 'Retry-After']) {
      const value = error.getResponse().headers.get(name)
      if (value) c.header(name, value)
    }
    return errorResponse(c, new AppError(error.status, code, message))
  }
  console.error('Unhandled request error', { requestId: c.get('requestId'), errorType: error.name })
  return errorResponse(c, new AppError(500, 'INTERNAL_ERROR', 'Internal server error'))
}
