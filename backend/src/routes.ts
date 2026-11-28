import type { Hono } from 'hono'
import type { Pool } from 'pg'
import type { Account } from './accounts.js'

export type BackendEnv = {
  Variables: {
    requestId: string
    account: Account
  }
}

export interface RouteGroups {
  user: Hono<BackendEnv>
  admin: Hono<BackendEnv>
  internal: Hono<BackendEnv>
  db: Pool
}

export type RegisterRoutes = (groups: RouteGroups) => void
