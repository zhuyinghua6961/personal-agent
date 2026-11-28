import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { AppError } from '../../errors.js'

export const statuses = ['draft', 'published', 'withdrawn', 'scheduled', 'live', 'expired'] as const
export type StatusFilter = typeof statuses[number]
type Status = 'draft' | 'published' | 'withdrawn'

type AnnouncementRow = {
  id: string
  title: string
  body: string
  status: Status
  revision: number
  starts_at: Date | null
  ends_at: Date | null
  created_at: Date
  updated_at: Date
}

type VisibleRow = Pick<AnnouncementRow, 'id' | 'title' | 'body' | 'ends_at'> & {
  starts_at: Date
  read_at: Date | null
}

type Cursor = { time: Date; id: string }
export type Page = { limit: number; cursor: Cursor | null }
type Content = { title: string; body: string }

export function announcementNotFound() {
  return new AppError(404, 'ANNOUNCEMENT_NOT_FOUND', 'Announcement not found')
}

function toAdminAnnouncement(row: AnnouncementRow, now: Date) {
  let displayStatus: Exclude<StatusFilter, 'published'>
  if (row.status !== 'published') displayStatus = row.status
  else if (row.starts_at && row.starts_at > now) displayStatus = 'scheduled'
  else if (row.ends_at && row.ends_at <= now) displayStatus = 'expired'
  else displayStatus = 'live'

  return {
    id: row.id,
    title: row.title,
    body: row.body,
    status: row.status,
    displayStatus,
    revision: row.revision,
    startsAt: row.starts_at?.toISOString() ?? null,
    endsAt: row.ends_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

function paginate<Row extends { id: string }, Item>(
  rows: Row[], limit: number, sortTime: (row: Row) => Date, map: (row: Row) => Item,
) {
  const last = rows.length > limit ? rows[limit - 1] : undefined
  return {
    items: rows.slice(0, limit).map(map),
    nextCursor: last
      ? Buffer.from(JSON.stringify([sortTime(last).toISOString(), last.id])).toString('base64url')
      : null,
  }
}

export async function listAdminAnnouncements(db: Pool, status: StatusFilter | undefined, page: Page, now: Date) {
  const { rows } = await db.query<AnnouncementRow>(
    `SELECT * FROM announcements
     WHERE ($1::text IS NULL OR status = $1 OR (status = 'published' AND CASE $1
       WHEN 'scheduled' THEN starts_at > $2
       WHEN 'live' THEN starts_at <= $2 AND (ends_at IS NULL OR ends_at > $2)
       WHEN 'expired' THEN ends_at <= $2
       ELSE false END))
       AND ($3::timestamptz IS NULL OR (created_at, id) < ($3, $4::uuid))
     ORDER BY created_at DESC, id DESC LIMIT $5`,
    [status ?? null, now, page.cursor?.time ?? null, page.cursor?.id ?? null, page.limit + 1],
  )
  return paginate(rows, page.limit, (row) => row.created_at, (row) => toAdminAnnouncement(row, now))
}

export async function listUserAnnouncements(db: Pool, accountId: string, page: Page, now: Date) {
  const { rows } = await db.query<VisibleRow>(
    `SELECT a.id, a.title, a.body, a.starts_at, a.ends_at, r.read_at
     FROM announcements a
     LEFT JOIN announcement_reads r ON r.announcement_id = a.id AND r.account_id = $1
     WHERE a.status = 'published' AND a.starts_at <= $2 AND (a.ends_at IS NULL OR a.ends_at > $2)
       AND ($3::timestamptz IS NULL OR (a.starts_at, a.id) < ($3, $4::uuid))
     ORDER BY a.starts_at DESC, a.id DESC LIMIT $5`,
    [accountId, now, page.cursor?.time ?? null, page.cursor?.id ?? null, page.limit + 1],
  )
  return paginate(rows, page.limit, (row) => row.starts_at, (row) => ({
    id: row.id,
    title: row.title,
    body: row.body,
    startsAt: row.starts_at.toISOString(),
    endsAt: row.ends_at?.toISOString() ?? null,
    readAt: row.read_at?.toISOString() ?? null,
  }))
}

export async function createDraft(db: Pool, content: Content, now: Date) {
  const { rows: [row] } = await db.query<AnnouncementRow>(
    `INSERT INTO announcements (id, title, body, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $4) RETURNING *`,
    [randomUUID(), content.title, content.body, now],
  )
  return toAdminAnnouncement(row, now)
}

export async function lockForChange(tx: PoolClient, id: string, revision: number, expectedStatus: Status) {
  const { rows: [row] } = await tx.query<AnnouncementRow>(
    'SELECT * FROM announcements WHERE id = $1 FOR UPDATE', [id],
  )
  if (!row) throw announcementNotFound()
  if (row.revision !== revision) {
    throw new AppError(409, 'REVISION_CONFLICT', 'Announcement has changed')
  }
  if (row.status !== expectedStatus) {
    throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Announcement status does not allow this operation')
  }
  return row
}

export async function updateDraft(tx: PoolClient, id: string, content: Content, now: Date) {
  const { rows: [row] } = await tx.query<AnnouncementRow>(
    `UPDATE announcements SET title = $2, body = $3, updated_at = $4, revision = revision + 1
     WHERE id = $1 RETURNING *`,
    [id, content.title, content.body, now],
  )
  return toAdminAnnouncement(row, now)
}

export async function publishDraft(tx: PoolClient, id: string, startsAt: Date, endsAt: Date | null, now: Date) {
  const { rows: [row] } = await tx.query<AnnouncementRow>(
    `UPDATE announcements SET status = 'published', starts_at = $2, ends_at = $3,
     updated_at = $4, revision = revision + 1 WHERE id = $1 RETURNING *`,
    [id, startsAt, endsAt, now],
  )
  return toAdminAnnouncement(row, now)
}

export async function withdrawAnnouncement(tx: PoolClient, id: string, now: Date) {
  const { rows: [row] } = await tx.query<AnnouncementRow>(
    `UPDATE announcements SET status = 'withdrawn', updated_at = $2, revision = revision + 1
     WHERE id = $1 RETURNING *`,
    [id, now],
  )
  return toAdminAnnouncement(row, now)
}

export async function confirmRead(tx: PoolClient, accountId: string, id: string, clock: () => Date) {
  // Hold the announcement stable until the read is recorded. Other readers can proceed concurrently.
  const { rows: [announcement] } = await tx.query<Pick<AnnouncementRow, 'status' | 'starts_at' | 'ends_at'>>(
    'SELECT status, starts_at, ends_at FROM announcements WHERE id = $1 FOR SHARE', [id],
  )
  const now = clock()
  if (announcement?.status !== 'published' || !announcement.starts_at || announcement.starts_at > now
    || (announcement.ends_at && announcement.ends_at <= now)) {
    throw announcementNotFound()
  }

  const { rows: [inserted] } = await tx.query<{ read_at: Date }>(
    `INSERT INTO announcement_reads (account_id, announcement_id, read_at) VALUES ($1, $2, $3)
     ON CONFLICT (account_id, announcement_id) DO NOTHING RETURNING read_at`,
    [accountId, id, now],
  )
  if (inserted) return { readAt: inserted.read_at.toISOString() }

  const { rows: [existing] } = await tx.query<{ read_at: Date }>(
    'SELECT read_at FROM announcement_reads WHERE account_id = $1 AND announcement_id = $2',
    [accountId, id],
  )
  return { readAt: existing.read_at.toISOString() }
}
