import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { lockOwnerChanges, type Account, type AccountRole, type AccountStatus } from '../../accounts.js';
import { withTransaction } from '../../db.js';
import { roles, statuses, writeAdminAuditEvent } from './audit.js';
import type { InvitationStatus } from './invitations.js';

export class AdminAccountsError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, readonly code: string, message: string) {
    super(message);
  }
}

export function invalid(message: string): never {
  throw new AdminAccountsError(400, 'INVALID_REQUEST', message);
}

type AccountSummary = Omit<Account, 'updatedAt'>;

const accountFields = 'id, email, role, status, created_at AS "createdAt", last_login_at AS "lastLoginAt", revision';
type Invitation = { id: string; email: string; status: InvitationStatus; createdAt: Date };
const invitationFields = 'id, email, status, created_at AS "createdAt"';
export const isUuid = (value: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const validText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');

export async function getAccount(db: Pool | PoolClient, id: string, lock = false): Promise<AccountSummary> {
  if (!validText(id, 1024)) invalid('Invalid account ID');
  const { rows: [account] } = await db.query<AccountSummary>(
    `SELECT ${accountFields} FROM accounts WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id],
  );
  if (!account) throw new AdminAccountsError(404, 'ACCOUNT_NOT_FOUND', 'Account not found');
  return account;
}

function limitOf(value?: string): number {
  if (value === undefined) return 25;
  if (!/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > 100) invalid('Limit must be between 1 and 100');
  return Number(value);
}

function encodeCursor(value: string | [string, string]): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function decodeCursor(value: string): unknown {
  if (!/^[A-Za-z0-9_-]{1,8192}$/.test(value)) invalid('Invalid cursor');
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return invalid('Invalid cursor');
  }
}

export async function listAccounts(db: Pool, query: Record<string, string>) {
  const { q, role, status, cursor } = query;
  if (q !== undefined && q !== '' && !validText(q, 256)) invalid('Invalid search query');
  if (role !== undefined && !roles.some((value) => value === role)) invalid('Invalid role');
  if (status !== undefined && !statuses.some((value) => value === status)) invalid('Invalid status');
  const after = cursor === undefined ? null : decodeCursor(cursor);
  if (cursor !== undefined && !validText(after, 1024)) invalid('Invalid cursor');
  const limit = limitOf(query.limit);
  const { rows } = await db.query<AccountSummary>(
    `SELECT ${accountFields} FROM accounts
     WHERE ($1::text IS NULL OR strpos(lower(coalesce(email, '')), lower($1)) > 0 OR strpos(lower(id), lower($1)) > 0)
       AND ($2::text IS NULL OR role = $2) AND ($3::text IS NULL OR status = $3)
       AND ($4::text IS NULL OR id > $4)
     ORDER BY id LIMIT $5`,
    [q?.trim() || null, role ?? null, status ?? null, after, limit + 1],
  );
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1].id) : null };
}

async function asOwner<T>(db: Pool, actorId: string, action: (tx: PoolClient) => Promise<T>): Promise<T> {
  return withTransaction(db, async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    // Re-check the actor and count owners after earlier account mutations commit.
    await lockOwnerChanges(tx);
    const actor = await getAccount(tx, actorId);
    if (actor.status === 'suspended') throw new AdminAccountsError(403, 'ACCOUNT_SUSPENDED', 'Account is suspended');
    if (actor.role !== 'owner') throw new AdminAccountsError(403, 'FORBIDDEN', 'Owner role required');
    return action(tx);
  });
}

export async function updateAccount(db: Pool, actorId: string, requestId: string, id: string, body: Record<string, unknown>) {
  const { revision, role, status, reason } = body;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) invalid('Invalid revision');
  if (role === undefined && status === undefined) invalid('Provide a role or status');
  if (role !== undefined && !roles.some((value) => value === role)) invalid('Invalid role');
  if (status !== undefined && !statuses.some((value) => value === status)) invalid('Invalid status');
  if (!validText(reason, 500)) invalid('Provide a reason of up to 500 characters');

  return asOwner(db, actorId, async (tx) => {
    const account = await getAccount(tx, id, true);
    if (account.revision !== revision) throw new AdminAccountsError(409, 'REVISION_CONFLICT', 'Account revision changed');
    const nextRole = (role ?? account.role) as AccountRole;
    const nextStatus = (status ?? account.status) as AccountStatus;
    if (nextRole === account.role && nextStatus === account.status) {
      throw new AdminAccountsError(409, 'INVALID_STATUS_TRANSITION', 'The requested role and status are already set');
    }
    if (account.role === 'owner' && account.status === 'active' && (nextRole !== 'owner' || nextStatus !== 'active')) {
      const { rowCount } = await tx.query(
        "SELECT 1 FROM accounts WHERE role = 'owner' AND status = 'active' AND id <> $1 LIMIT 1", [id],
      );
      if (!rowCount) throw new AdminAccountsError(409, 'LAST_ACTIVE_OWNER', 'At least one active owner must remain');
    }
    const { rows: [updated] } = await tx.query<AccountSummary>(
      `UPDATE accounts SET role = $2, status = $3, revision = revision + 1, updated_at = now()
       WHERE id = $1 RETURNING ${accountFields}`,
      [id, nextRole, nextStatus],
    );
    await writeAdminAuditEvent(tx, {
      actorId, requestId, action: 'account.update', targetId: id, result: 'success', reason,
      changes: {
        role: nextRole === account.role ? undefined : { before: account.role, after: nextRole },
        status: nextStatus === account.status ? undefined : { before: account.status, after: nextStatus },
      },
    });
    return updated;
  });
}

export async function createInvitation(db: Pool, actorId: string, requestId: string, body: Record<string, unknown>) {
  if (!validText(body.email, 254) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())) invalid('Invalid email');
  const email = body.email.trim().toLowerCase();
  return asOwner(db, actorId, async (tx) => {
    const { rows: [existing] } = await tx.query<Invitation>(
      `SELECT ${invitationFields} FROM account_invitations
       WHERE lower(email) = $1 AND status IN ('pending', 'sent') FOR UPDATE`,
      [email],
    );
    if (existing) return { id: existing.id, status: existing.status };
    const { rows: [invitation] } = await tx.query<Invitation>(
      "INSERT INTO account_invitations (id, email) VALUES ($1, $2) RETURNING id, status", [randomUUID(), email],
    );
    await writeAdminAuditEvent(tx, {
      actorId, requestId, action: 'account.invite', targetId: invitation.id, result: 'success',
    });
    return { id: invitation.id, status: invitation.status };
  });
}

export async function getInvitation(db: Pool, id: string) {
  if (!isUuid(id)) invalid('Invalid invitation ID');
  const { rows: [invitation] } = await db.query<Invitation>(
    `SELECT ${invitationFields} FROM account_invitations WHERE id = $1`, [id],
  );
  if (!invitation) throw new AdminAccountsError(404, 'INVITATION_NOT_FOUND', 'Invitation not found');
  return invitation;
}

export async function listAuditEvents(db: Pool, query: Record<string, string>) {
  const { actorId, action, targetId, from, to, cursor } = query;
  for (const value of [actorId, action, targetId]) {
    if (value !== undefined && !validText(value, 1024)) invalid('Invalid audit filter');
  }
  for (const value of [from, to]) {
    if (value !== undefined && (!/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value)))) {
      invalid('Invalid audit date');
    }
  }
  if (from && to && Date.parse(from) >= Date.parse(to)) invalid('Invalid date range');
  const after = cursor === undefined ? [null, null] : decodeCursor(cursor);
  if (!Array.isArray(after) || after.length !== 2 || (cursor !== undefined &&
    (typeof after[0] !== 'string' || !Number.isFinite(Date.parse(after[0])) ||
      typeof after[1] !== 'string' || !/^[1-9]\d{0,18}$/.test(after[1]) || BigInt(after[1]) > 9_223_372_036_854_775_807n))) {
    invalid('Invalid cursor');
  }
  const limit = limitOf(query.limit);
  const { rows } = await db.query<{ id: string; createdAt: Date }>(
    `SELECT id::text, actor_id AS "actorId", action, target_id AS "targetId", created_at AS "createdAt",
       result, request_id AS "requestId", changes, reason
     FROM admin_audit_events
     WHERE ($1::text IS NULL OR actor_id = $1) AND ($2::text IS NULL OR action = $2)
       AND ($3::text IS NULL OR target_id = $3) AND ($4::timestamptz IS NULL OR created_at >= $4)
       AND ($5::timestamptz IS NULL OR created_at < $5)
       AND ($6::timestamptz IS NULL OR (created_at, admin_audit_events.id) < ($6, $7::bigint))
     ORDER BY created_at DESC, admin_audit_events.id DESC LIMIT $8`,
    [actorId ?? null, action ?? null, targetId ?? null, from ? new Date(from) : null, to ? new Date(to) : null,
      after[0] ? new Date(after[0]) : null, after[1], limit + 1],
  );
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > limit ? encodeCursor([last.createdAt.toISOString(), last.id]) : null };
}
