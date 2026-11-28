import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test } from 'node:test'
import { serve } from '@hono/node-server'
import { createAnnouncementsClient } from '../../frontend/user/src/features/announcements/index.mjs'
import { startLocalJwks } from '../scripts/local-identity.js'
import { createApp } from '../src/app.js'
import { createPool } from '../src/db.js'
import { registerRoutes as registerAccounts } from '../src/features/admin-accounts/index.js'
import { createAnnouncementRoutes } from '../src/features/announcements/index.js'
import { runMigrations } from '../src/migrate.js'

type AdminAnnouncement = {
  id: string; revision: number; status: string; displayStatus: string;
  title: string; body: string; startsAt: string | null; endsAt: string | null;
}
type Page<T> = { items: T[]; nextCursor: string | null }

test('announcement lifecycle over HTTP with PostgreSQL and independent device sessions', async (t) => {
  const address = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
  assert.ok(address, 'Set TEST_DATABASE_URL or DATABASE_URL to a local PostgreSQL database')
  const baseDb = createPool(address)
  const schema = `announcement_test_${randomUUID().replaceAll('-', '')}`
  t.after(async () => {
    try {
      await baseDb.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    } finally {
      await baseDb.end()
    }
  })
  await baseDb.query(`CREATE SCHEMA ${schema}`)
  const testUrl = new URL(address)
  testUrl.searchParams.set('options', `-c search_path=${schema}`)
  const db = createPool(testUrl.href)
  t.after(() => db.end())
  await runMigrations(db)
  await db.query("INSERT INTO accounts (id, role) VALUES ('operator', 'operator'), ('owner', 'owner')")

  const jwks = await startLocalJwks()
  t.after(jwks.close)
  const oidc = {
    issuer: jwks.origin, jwksUrl: jwks.url, userAudience: 'user-api',
    adminAudience: 'admin-api', adminClientId: 'admin-web', adminClientClaim: 'client_id' as const,
  }
  let clock = new Date('2026-12-01T00:00:00.000Z')
  const setClock = (timestamp: string) => { clock = new Date(timestamp) }
  const registerAnnouncements = createAnnouncementRoutes(() => clock)
  const app = createApp({ db, oidc, registerRoutes: (groups) => {
    registerAccounts(groups)
    registerAnnouncements(groups)
  } })
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  await once(server, 'listening')
  const bound = server.address()
  assert.ok(bound && typeof bound !== 'string')
  const origin = `http://127.0.0.1:${bound.port}`

  const adminClaims = { iss: oidc.issuer, aud: oidc.adminAudience, client_id: oidc.adminClientId }
  const userClaims = { iss: oidc.issuer, aud: oidc.userAudience, sub: 'same-account' }
  const [operator, owner, unauthorized, tokenA, tokenB, other] = await Promise.all([
    jwks.mint({ ...adminClaims, sub: 'operator' }),
    jwks.mint({ ...adminClaims, sub: 'owner' }),
    jwks.mint({ ...adminClaims, sub: userClaims.sub }),
    jwks.mint(userClaims), jwks.mintEs256(userClaims), jwks.mint({ ...userClaims, sub: 'other-account' }),
  ])
  assert.notEqual(tokenA, tokenB)

  function request(token: string, path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers)
    headers.set('Authorization', `Bearer ${token}`)
    if (init?.body) headers.set('Content-Type', 'application/json')
    return fetch(`${origin}${path}`, { ...init, headers, signal: AbortSignal.timeout(5_000) })
  }
  async function payload<T>(response: Response, status: number): Promise<T> {
    const data = await response.json()
    assert.equal(response.status, status, JSON.stringify(data))
    return data as T
  }
  async function expectError(response: Response, status: number, code: string) {
    const { error } = await payload<{ error: { code: string; requestId: string } }>(response, status)
    assert.equal(error.code, code)
    assert.ok(error.requestId)
    assert.equal(error.requestId, response.headers.get('x-request-id'))
  }
  const client = (token: string) => createAnnouncementsClient(async (path, init) => {
    const response = await request(token, path, init)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return payload(response, 200)
  })
  const deviceA = client(tokenA)
  const deviceB = client(tokenB)
  const collection = '/v1/admin/announcements'
  const create = async (title: string, body: string) => payload<AdminAnnouncement>(
    await request(operator, collection, { method: 'POST', body: JSON.stringify({ title, body }) }), 201,
  )
  const change = (id: string, operation: string, body: object) => request(operator,
    `${collection}/${id}${operation ? `/${operation}` : ''}`,
    { method: operation ? 'POST' : 'PATCH', body: JSON.stringify(body) })
  const adminList = async (query: string) => payload<Page<AdminAnnouncement>>(
    await request(operator, `${collection}${query}`), 200,
  )
  const tryRead = (id: string) => request(tokenA, `/v1/announcements/${id}/read`, { method: 'PUT' })

  await expectError(await request(unauthorized, collection), 403, 'FORBIDDEN')
  await expectError(await request(tokenA, collection), 401, 'UNAUTHENTICATED')
  await expectError(await request(operator, '/v1/admin/audit-events'), 403, 'FORBIDDEN')
  await expectError(await request(tokenA, '/v1/announcements?cursor=bad'), 400, 'INVALID_REQUEST')

  const draft = await create('Scheduled', 'Draft body')
  assert.equal(draft.status, 'draft')
  assert.equal(draft.revision, 1)
  assert.deepEqual((await deviceA.list()).items, [])
  await expectError(await tryRead(draft.id), 404, 'ANNOUNCEMENT_NOT_FOUND')
  const updated = await payload<AdminAnnouncement>(await change(draft.id, '', { revision: 1, body: 'Plain <b>text</b>\nLine two' }), 200)
  assert.equal(updated.revision, 2)
  assert.equal(updated.title, draft.title)
  await expectError(await change(draft.id, '', { revision: 1, title: 'Stale' }), 409, 'REVISION_CONFLICT')

  const startsAt = '2026-12-01T01:00:00.000Z'
  const endsAt = '2026-12-01T02:00:00.000Z'
  await expectError(await change(draft.id, 'publish', { revision: 2, startsAt, endsAt: startsAt }), 400, 'INVALID_REQUEST')
  await expectError(await change(draft.id, 'publish', { revision: 2, startsAt: '2026-02-30T01:00:00Z' }), 400, 'INVALID_REQUEST')
  const publishResponse = await change(draft.id, 'publish', { revision: 2, startsAt, endsAt })
  const published = await payload<AdminAnnouncement>(publishResponse, 200)
  assert.equal(published.displayStatus, 'scheduled')
  assert.equal(published.body, updated.body)
  assert.deepEqual((await adminList('?status=scheduled')).items.map(({ id }) => id), [draft.id])
  await expectError(await change(draft.id, '', { revision: published.revision, body: 'Edit after publish' }), 409, 'INVALID_STATUS_TRANSITION')

  setClock('2026-12-01T00:59:59.999Z')
  assert.deepEqual((await deviceA.list()).items, [])
  await expectError(await tryRead(draft.id), 404, 'ANNOUNCEMENT_NOT_FOUND')
  setClock(startsAt)
  assert.equal((await adminList('?status=live')).items[0].displayStatus, 'live')
  assert.deepEqual((await deviceB.list()).items, [{ id: draft.id, title: updated.title, body: updated.body, startsAt, endsAt, readAt: null }])
  const receipt = await deviceA.markRead(draft.id)
  assert.deepEqual(receipt, { readAt: startsAt })

  setClock('2026-12-01T01:15:00.000Z')
  assert.equal((await deviceB.list()).items[0].readAt, receipt.readAt)
  assert.deepEqual(await deviceB.markRead(draft.id), receipt)
  assert.equal((await client(other).list()).items[0].readAt, null)

  const immediateDraft = await create('Immediate', 'Immediate body')
  const immediate = await payload<AdminAnnouncement>(await change(immediateDraft.id, 'publish', { revision: 1 }), 200)
  assert.equal(immediate.startsAt, clock.toISOString())
  assert.equal(immediate.endsAt, null)
  const firstPage = await deviceB.list({ limit: 1 })
  assert.equal(firstPage.items[0].id, immediate.id)
  assert.ok(firstPage.nextCursor)
  const nextPage = await deviceB.list({ limit: 1, cursor: firstPage.nextCursor })
  assert.equal(nextPage.items[0].id, draft.id)
  assert.equal(nextPage.nextCursor, null)
  const adminFirst = await adminList('?status=published&limit=1')
  assert.ok(adminFirst.nextCursor)
  assert.equal((await adminList(`?status=published&limit=1&cursor=${adminFirst.nextCursor}`)).items[0].id, draft.id)

  const reads = await Promise.all([deviceA.markRead(immediate.id), deviceB.markRead(immediate.id)])
  assert.deepEqual(reads[0], reads[1])
  const withdrawResponse = await change(immediate.id, 'withdraw', { revision: immediate.revision, reason: 'Correction' })
  const withdrawn = await payload<AdminAnnouncement>(withdrawResponse, 200)
  assert.equal(withdrawn.status, 'withdrawn')
  assert.equal(withdrawn.body, immediate.body)
  assert.deepEqual((await deviceB.list()).items.map(({ id }) => id), [draft.id])
  await expectError(await tryRead(immediate.id), 404, 'ANNOUNCEMENT_NOT_FOUND')
  const saved = await db.query('SELECT count(*)::int AS count FROM announcement_reads WHERE announcement_id = $1', [immediate.id])
  assert.equal(saved.rows[0].count, 1)

  setClock('2026-12-01T01:59:59.999Z')
  assert.equal((await deviceB.list()).items[0].id, draft.id)
  setClock(endsAt)
  assert.deepEqual((await deviceB.list()).items, [])
  assert.equal((await adminList('?status=expired')).items[0].displayStatus, 'expired')
  await expectError(await tryRead(draft.id), 404, 'ANNOUNCEMENT_NOT_FOUND')

  type Audit = { action: string; actorId: string; requestId: string; changes: object; reason: string | null }
  const audit = async (id: string, action: string) => (await payload<Page<Audit>>(
    await request(owner, `/v1/admin/audit-events?targetId=${id}&action=${action}`), 200,
  )).items.map(({ action, actorId, requestId, changes, reason }) => ({ action, actorId, requestId, changes, reason }))
  assert.deepEqual(await audit(draft.id, 'announcement.publish'), [{
    action: 'announcement.publish', actorId: 'operator', requestId: publishResponse.headers.get('x-request-id'),
    changes: { startsAt, endsAt }, reason: null,
  }])
  assert.deepEqual(await audit(immediate.id, 'announcement.withdraw'), [{
    action: 'announcement.withdraw', actorId: 'operator', requestId: withdrawResponse.headers.get('x-request-id'),
    changes: {}, reason: 'Correction',
  }])
})
