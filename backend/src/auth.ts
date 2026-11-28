import { createRemoteJWKSet, errors, jwtVerify } from 'jose'
import type { JWTPayload } from 'jose'
import type { MiddlewareHandler } from 'hono'
import type { Pool } from 'pg'
import { getOrCreateAccount } from './accounts.js'
import type { AccountRole } from './accounts.js'
import type { OidcConfig } from './config.js'
import { AppError } from './errors.js'
import type { BackendEnv } from './routes.js'

const unauthenticated = () => new AppError(401, 'UNAUTHENTICATED', 'A valid access token is required')
const forbidden = () => new AppError(403, 'FORBIDDEN', 'This account lacks the required role')

export function createAuthMiddleware(config: OidcConfig, db: Pool) {
  const jwks = createRemoteJWKSet(config.jwksUrl, { timeoutDuration: 3000 })

  function authenticate(group: 'user' | 'admin'): MiddlewareHandler<BackendEnv> {
    const admin = group === 'admin'
    const audience = admin ? config.adminAudience : config.userAudience
    const otherAudience = admin ? config.userAudience : config.adminAudience
    return async (c, next) => {
      const token = /^Bearer[ \t]+(\S+)$/i.exec(c.req.header('Authorization') ?? '')?.[1]
      if (!token) throw unauthenticated()

      let payload: JWTPayload
      try {
        const verified = await jwtVerify(token, jwks, {
          issuer: config.issuer,
          audience,
          algorithms: ['RS256', 'ES256'],
          requiredClaims: ['sub', 'exp'],
        })
        payload = verified.payload
      } catch (error) {
        if (error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid ||
          error instanceof errors.JWKInvalid || error instanceof errors.JWKSMultipleMatchingKeys ||
          (error instanceof errors.JOSEError && error.code === 'ERR_JOSE_GENERIC') || error instanceof TypeError) {
          console.error('OIDC verification service failed', { requestId: c.get('requestId') })
          throw new AppError(503, 'AUTH_UNAVAILABLE', 'Identity verification is temporarily unavailable')
        }
        throw unauthenticated()
      }

      const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
      if (audiences.some((value) => typeof value !== 'string') || audiences.includes(otherAudience) ||
        audiences.includes(config.adminClientId) || typeof payload.sub !== 'string' ||
        !payload.sub.trim() || !payload.sub.isWellFormed() || payload.sub.includes('\0') ||
        !Number.isFinite(payload.exp) ||
        (admin && payload[config.adminClientClaim] !== config.adminClientId)) {
        throw unauthenticated()
      }

      const email = typeof payload.email === 'string' && payload.email.trim() &&
        payload.email.isWellFormed() && !payload.email.includes('\0')
        ? payload.email.trim()
        : null
      const account = await getOrCreateAccount(db, payload.sub, email)
      if (account.status === 'suspended') {
        throw new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended')
      }
      if (admin && account.role !== 'operator' && account.role !== 'owner') throw forbidden()
      c.set('account', account)
      await next()
    }
  }

  return { user: authenticate('user'), admin: authenticate('admin') }
}

export function requireRole(...roles: AccountRole[]): MiddlewareHandler<BackendEnv> {
  return async (c, next) => {
    const account = c.get('account')
    if (!account) throw unauthenticated()
    if (!roles.includes(account.role)) throw forbidden()
    await next()
  }
}
