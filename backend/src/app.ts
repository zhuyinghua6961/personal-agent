import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import type { Pool } from 'pg'
import { createAuthMiddleware } from './auth.js'
import type { OidcConfig } from './config.js'
import { AppError, errorResponse, handleError } from './errors.js'
import type { BackendEnv, RegisterRoutes } from './routes.js'

interface AppOptions {
  db: Pool
  oidc: OidcConfig
  registerRoutes?: RegisterRoutes
}

export function createApp({ db, oidc, registerRoutes }: AppOptions) {
  const app = new Hono<BackendEnv>()
  const user = new Hono<BackendEnv>()
  const admin = new Hono<BackendEnv>()
  const internal = new Hono<BackendEnv>()
  const auth = createAuthMiddleware(oidc, db)

  app.use('*', async (c, next) => {
    const requestId = randomUUID()
    c.set('requestId', requestId)
    c.header('X-Request-Id', requestId)
    await next()
  })
  app.use('/v1/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const path = c.req.path
    const authenticate = path === '/v1/admin' || path.startsWith('/v1/admin/') ? auth.admin : auth.user
    await authenticate(c, next)
  })
  app.onError(handleError)
  app.notFound((c) => errorResponse(c, new AppError(404, 'NOT_FOUND', 'Route not found')))

  app.get('/healthz', (c) => c.json({ status: 'ok' }))
  user.get('/me', (c) => c.json({ id: c.get('account').id }))
  registerRoutes?.({ user, admin, internal, db })
  app.route('/v1/admin', admin)
  app.route('/v1', user)
  app.route('/internal/v1', internal)
  return app
}
