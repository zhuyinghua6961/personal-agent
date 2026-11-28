import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { after, before, describe, it } from 'node:test'
import { serve } from '@hono/node-server'
import { SignJWT } from 'jose'
import type { JWTPayload } from 'jose'
import { createLocalSigner, startLocalJwks } from '../scripts/local-identity.js'
import { bootstrapOwner } from '../src/accounts.js'
import { createApp } from '../src/app.js'
import { requireRole } from '../src/auth.js'
import type { OidcConfig } from '../src/config.js'
import { createPool } from '../src/db.js'
import { AppError } from '../src/errors.js'
import { runMigrations } from '../src/migrate.js'

describe('backend authentication with real PostgreSQL and HTTP JWKS', () => {
  const schema = `auth_test_${randomUUID().replaceAll('-', '')}`
  let baseDb: ReturnType<typeof createPool> | undefined
  let db: ReturnType<typeof createPool>
  let server: ReturnType<typeof serve> | undefined
  let identity: Awaited<ReturnType<typeof startLocalJwks>> | undefined
  let oidc: OidcConfig
  let origin: string

  before(async () => {
    const address = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
    assert.ok(address, 'Set TEST_DATABASE_URL or DATABASE_URL to a local PostgreSQL database')
    baseDb = createPool(address)
    await baseDb.query(`CREATE SCHEMA ${schema}`)
    const testUrl = new URL(address)
    testUrl.searchParams.set('options', `-c search_path=${schema}`)
    db = createPool(testUrl.href)
    const migrations = await Promise.all([runMigrations(db), runMigrations(db)])
    assert.equal(migrations.flat().filter((name) => name === '0001_accounts.sql').length, 1)
    assert.deepEqual(await runMigrations(db), [])

    identity = await startLocalJwks()
    oidc = {
      issuer: identity.origin, jwksUrl: identity.url, userAudience: 'user-api',
      adminAudience: 'admin-api', adminClientId: 'admin-web', adminClientClaim: 'client_id',
    }
    const app = createApp({
      db, oidc,
      registerRoutes: ({ user, admin }) => {
        admin.get('/probe', (c) => c.json({ role: c.get('account').role }))
        admin.get('/owner-only', requireRole('owner'), (c) => c.json({ id: c.get('account').id }))
        user.get('/invalid', () => { throw new AppError(400, 'INVALID_REQUEST', 'Invalid example') })
      },
    })
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    await once(server, 'listening')
    const listening = server.address()
    assert.ok(listening && typeof listening !== 'string')
    origin = `http://127.0.0.1:${listening.port}`
  })

  after(async () => {
    const startedServer = server
    if (startedServer) await new Promise<void>((resolve) => startedServer.close(() => resolve()))
    await identity?.close()
    await db?.end()
    if (baseDb) {
      try {
        await baseDb.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      } finally {
        await baseDb.end()
      }
    }
  })

  function userClaims(sub: string) {
    return { iss: oidc.issuer, aud: oidc.userAudience, sub }
  }

  function adminClaims(sub: string) {
    return { iss: oidc.issuer, aud: oidc.adminAudience, sub, client_id: oidc.adminClientId }
  }

  function mint(claims: JWTPayload) {
    assert.ok(identity)
    return identity.mint(claims)
  }

  function get(path: string, token?: string) {
    return fetch(`${origin}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(5000),
    })
  }

  async function expectError(response: Response, status: number, code: string) {
    assert.equal(response.status, status)
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
    const { error } = await response.json() as { error: { code: string; message: string; requestId: string } }
    assert.equal(error.code, code)
    assert.ok(error.message)
    assert.match(error.requestId, /^[a-f0-9-]{36}$/)
    assert.equal(response.headers.get('x-request-id'), error.requestId)
    if (status === 401) assert.equal(response.headers.get('www-authenticate'), 'Bearer')
  }

  it('returns consistent error bodies and request IDs', async () => {
    await expectError(await get('/v1/me'), 401, 'UNAUTHENTICATED')
    await expectError(await get('/v1/admin'), 401, 'UNAUTHENTICATED')
    await expectError(await get('/missing'), 404, 'NOT_FOUND')
    await expectError(await get('/v1/invalid', await mint(userClaims('example'))), 400, 'INVALID_REQUEST')
  })

  it('rejects invalid signatures, claims and algorithms before provisioning', async () => {
    const claims = userClaims('invalid-subject')
    const impostor = await createLocalSigner()
    const tokens = await Promise.all([
      impostor.mint(claims),
      mint({ ...claims, iss: 'https://different-issuer.example' }),
      mint({ ...claims, aud: 'native-client' }),
      mint({ ...claims, exp: 0 }),
      mint({ ...claims, exp: undefined }),
      mint({ ...claims, sub: undefined }),
      mint({ ...claims, sub: ' ' }),
      mint({ ...claims, sub: '\ud800' }),
      mint({ ...claims, nbf: Math.floor(Date.now() / 1000) + 3600 }),
      new SignJWT(claims).setExpirationTime('10m').setProtectedHeader({ alg: 'HS256' })
        .sign(new Uint8Array(32).fill(17)),
    ])
    for (const token of [...tokens, 'invalid']) {
      await expectError(await get('/v1/me', token), 401, 'UNAUTHENTICATED')
    }
    const rows = await db.query('SELECT id FROM accounts WHERE id = $1', [claims.sub])
    assert.equal(rows.rowCount, 0)
  })

  it('provisions one active user during concurrent first access, with identity from sub', async () => {
    assert.ok(identity)
    const claims = { ...userClaims('first-user'), email: 'user@example.test', role: 'owner' }
    const tokens = await Promise.all([mint(claims), identity.mintEs256(claims)])
    const responses = await Promise.all(tokens.map((token) => get('/v1/me?id=untrusted', token)))
    for (const response of responses) {
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await response.json(), { id: claims.sub })
    }
    const account = await db.query('SELECT role, status, email, revision, last_login_at FROM accounts WHERE id = $1', [claims.sub])
    assert.deepEqual(account.rows, [{ role: 'user', status: 'active', email: claims.email, revision: 1, last_login_at: null }])
  })

  it('bootstraps at most one owner under concurrency and safely repeats', async () => {
    await db.query("INSERT INTO accounts (id, status) VALUES ('suspended-candidate', 'suspended')")
    await assert.rejects(bootstrapOwner(db, 'suspended-candidate'), /suspended/)
    const results = await Promise.allSettled([
      bootstrapOwner(db, 'first-user'), bootstrapOwner(db, 'other-candidate'),
    ])
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    const owners = await db.query<{ id: string }>("SELECT id FROM accounts WHERE role = 'owner'")
    assert.equal(owners.rowCount, 1)
    const owner = owners.rows[0].id
    assert.equal(await bootstrapOwner(db, owner), 'already-initialized')
    await assert.rejects(bootstrapOwner(db, 'another-owner'), /owner already exists/)
    const response = await get('/v1/admin/owner-only', await mint(adminClaims(owner)))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { id: owner })
  })

  it('isolates API audiences and admin clients, then enforces the database role', async () => {
    const claims = adminClaims('administrator')
    await db.query("INSERT INTO accounts (id, role) VALUES ('administrator', 'operator')")
    const adminToken = await mint(claims)
    const userToken = await mint(userClaims(claims.sub))
    await expectError(await get('/v1/me', adminToken), 401, 'UNAUTHENTICATED')
    await expectError(await get('/v1/admin/probe', userToken), 401, 'UNAUTHENTICATED')
    await expectError(await get('/v1/%61dmin/probe', userToken), 401, 'UNAUTHENTICATED')
    await expectError(await get('/v1/admin/probe', await mint({ ...claims, client_id: 'other-web' })), 401, 'UNAUTHENTICATED')
    await expectError(await get('/v1/admin/probe', await mint({ ...claims, client_id: undefined })), 401, 'UNAUTHENTICATED')
    const dualAudienceToken = await mint({ ...claims, aud: [oidc.adminAudience, oidc.userAudience] })
    await expectError(await get('/v1/admin/probe', dualAudienceToken), 401, 'UNAUTHENTICATED')
    await expectError(await get('/v1/me', dualAudienceToken), 401, 'UNAUTHENTICATED')
    await expectError(await get('/v1/admin/probe', await mint(adminClaims('ordinary-user'))), 403, 'FORBIDDEN')
    const response = await get('/v1/admin/probe', adminToken)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { role: 'operator' })
    await expectError(await get('/v1/admin/owner-only', adminToken), 403, 'FORBIDDEN')
  })

  it('rejects previously valid user and admin tokens after an account is suspended', async () => {
    const userToken = await mint(userClaims('administrator'))
    const adminToken = await mint(adminClaims('administrator'))
    await db.query("UPDATE accounts SET status = 'suspended' WHERE id = 'administrator'")
    await expectError(await get('/v1/me', userToken), 403, 'ACCOUNT_SUSPENDED')
    await expectError(await get('/v1/admin/probe', adminToken), 403, 'ACCOUNT_SUSPENDED')
  })
})
