import { withTransaction } from '../../db.js'
import { AppError } from '../../errors.js'
import type { RegisterRoutes } from '../../routes.js'
import { writeAdminAuditEvent } from '../admin-accounts/index.js'
import {
  announcementNotFound, confirmRead, createDraft, listAdminAnnouncements, listUserAnnouncements,
  lockForChange, publishDraft, statuses, updateDraft, withdrawAnnouncement,
} from './store.js'
import type { Page } from './store.js'

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
const utcDate = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(?:Z|\+00:00)$/

function invalid(message: string) {
  return new AppError(400, 'INVALID_REQUEST', message)
}

function readId(id: string) {
  if (!uuid.test(id)) throw announcementNotFound()
  return id
}

function readDate(value: unknown, field: string) {
  const parts = typeof value === 'string' ? utcDate.exec(value) : null
  if (!parts || parts[1].startsWith('0000-')) throw invalid(`${field} must be an ISO 8601 UTC timestamp`)
  const canonical = `${parts[1]}.${(parts[2] ?? '').padEnd(3, '0')}Z`
  const date = new Date(canonical)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== canonical) {
    throw invalid(`${field} must be an ISO 8601 UTC timestamp`)
  }
  return date
}

function readPage(query: Record<string, string>): Page {
  const limit = query.limit === undefined ? 20 : Number(query.limit)
  if ((query.limit !== undefined && !/^\d+$/.test(query.limit)) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw invalid('limit must be an integer from 1 to 100')
  }
  if (query.cursor === undefined) return { limit, cursor: null }
  try {
    if (!/^[\w-]{1,128}$/.test(query.cursor)) throw new Error('Invalid encoding')
    const value: unknown = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'))
    if (!Array.isArray(value) || value.length !== 2 || typeof value[1] !== 'string' || !uuid.test(value[1])) {
      throw new Error('Invalid cursor fields')
    }
    return { limit, cursor: { time: readDate(value[0], 'cursor'), id: value[1] } }
  } catch {
    throw invalid('Invalid announcement cursor')
  }
}

async function readObject(request: Request): Promise<Record<string, unknown>> {
  const value: unknown = await request.json().catch(() => null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Expected a JSON object')
  return value as Record<string, unknown>
}

function readText(value: unknown, field: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max) {
    throw invalid(`${field} must contain 1 to ${max} characters of text`)
  }
  return field === 'body' ? value : value.trim()
}

function readRevision(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw invalid('revision must be a positive integer')
  }
  return value
}

export function createAnnouncementRoutes(now: () => Date = () => new Date()): RegisterRoutes {
  return ({ admin, user, db }) => {
    admin.get('/announcements', async (c) => {
      const query = c.req.query()
      const status = statuses.find((value) => value === query.status)
      if (query.status !== undefined && !status) throw invalid('Invalid announcement status')
      return c.json(await listAdminAnnouncements(db, status, readPage(query), now()))
    })

    admin.post('/announcements', async (c) => {
      const input = await readObject(c.req.raw)
      const title = readText(input.title, 'title', 200)
      const body = readText(input.body, 'body', 20_000)
      return c.json(await createDraft(db, { title, body }, now()), 201)
    })

    admin.patch('/announcements/:id', async (c) => {
      const id = readId(c.req.param('id'))
      const input = await readObject(c.req.raw)
      const revision = readRevision(input.revision)
      const title = input.title === undefined ? undefined : readText(input.title, 'title', 200)
      const body = input.body === undefined ? undefined : readText(input.body, 'body', 20_000)
      if (title === undefined && body === undefined) throw invalid('Expected title or body')

      const announcement = await withTransaction(db, async (tx) => {
        const draft = await lockForChange(tx, id, revision, 'draft')
        return updateDraft(tx, id, { title: title ?? draft.title, body: body ?? draft.body }, now())
      })
      return c.json(announcement)
    })

    admin.post('/announcements/:id/publish', async (c) => {
      const id = readId(c.req.param('id'))
      const input = await readObject(c.req.raw)
      const revision = readRevision(input.revision)
      const scheduledAt = input.startsAt === undefined ? undefined : readDate(input.startsAt, 'startsAt')
      const endsAt = input.endsAt == null ? null : readDate(input.endsAt, 'endsAt')

      const announcement = await withTransaction(db, async (tx) => {
        await lockForChange(tx, id, revision, 'draft')
        const time = now()
        const startsAt = scheduledAt ?? time
        if (endsAt && endsAt <= startsAt) throw invalid('endsAt must be later than startsAt')

        const published = await publishDraft(tx, id, startsAt, endsAt, time)
        await writeAdminAuditEvent(tx, {
          actorId: c.get('account').id,
          requestId: c.get('requestId'),
          action: 'announcement.publish',
          targetId: id,
          result: 'success',
          changes: { startsAt: startsAt.toISOString(), endsAt: endsAt?.toISOString() ?? null },
        })
        return published
      })
      return c.json(announcement)
    })

    admin.post('/announcements/:id/withdraw', async (c) => {
      const id = readId(c.req.param('id'))
      const input = await readObject(c.req.raw)
      const revision = readRevision(input.revision)
      const reason = readText(input.reason, 'reason', 500)

      const announcement = await withTransaction(db, async (tx) => {
        await lockForChange(tx, id, revision, 'published')
        const withdrawn = await withdrawAnnouncement(tx, id, now())
        await writeAdminAuditEvent(tx, {
          actorId: c.get('account').id,
          requestId: c.get('requestId'),
          action: 'announcement.withdraw',
          targetId: id,
          result: 'success',
          reason,
        })
        return withdrawn
      })
      return c.json(announcement)
    })

    user.get('/announcements', async (c) => {
      return c.json(await listUserAnnouncements(db, c.get('account').id, readPage(c.req.query()), now()))
    })

    user.put('/announcements/:id/read', async (c) => {
      const id = readId(c.req.param('id'))
      const accountId = c.get('account').id
      return c.json(await withTransaction(db, (tx) => confirmRead(tx, accountId, id, now)))
    })
  }
}

export const registerRoutes = createAnnouncementRoutes()
