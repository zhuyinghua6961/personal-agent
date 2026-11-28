import type { AccountRole, AccountStatus } from '../../accounts.js';

export const roles = ['user', 'operator', 'owner'] as const satisfies readonly AccountRole[];
export const statuses = ['active', 'suspended'] as const satisfies readonly AccountStatus[];

type Change<T> = { before: T; after: T };
type AuditChanges = {
  'account.update': { role?: Change<AccountRole>; status?: Change<AccountStatus> };
  'account.invite': never;
  'model_config.publish': { versionId?: string; previousVersionId?: string | null };
  'model_config.rollback': { versionId?: string; previousVersionId?: string | null; targetVersionId?: string };
  'model_config.test': { providerId?: string; modelId?: string; latencyMs?: number; errorCode?: string };
  'model_config.credential_update': { providerId?: string; hasApiKey?: boolean; errorCode?: string };
  'announcement.publish': { startsAt?: string; endsAt?: string | null };
  'announcement.withdraw': never;
};

type AuditAction = keyof AuditChanges;
const fields = {
  'account.update': ['role', 'status'],
  'account.invite': [],
  'model_config.publish': ['versionId', 'previousVersionId'],
  'model_config.rollback': ['versionId', 'previousVersionId', 'targetVersionId'],
  'model_config.test': ['providerId', 'modelId', 'latencyMs', 'errorCode'],
  'model_config.credential_update': ['providerId', 'hasApiKey', 'errorCode'],
  'announcement.publish': ['startsAt', 'endsAt'],
  'announcement.withdraw': [],
} as const satisfies { [A in AuditAction]: readonly (keyof AuditChanges[A])[] };

export type AuditEventInput = {
  [A in AuditAction]: {
    actorId: string;
    requestId: string;
    targetId: string;
    action: A;
    result: 'success' | 'failure';
    changes?: AuditChanges[A];
    reason?: string;
  };
}[AuditAction];

interface AuditTransaction {
  query(sql: string, values: unknown[]): Promise<unknown>;
}

const actionsWithReason = new Set<AuditAction>([
  'account.update', 'model_config.publish', 'model_config.rollback', 'announcement.withdraw',
]);

function readField(key: string, value: unknown): unknown {
  if (key === 'role' || key === 'status') {
    if (typeof value !== 'object' || value === null) return undefined;
    const { before, after } = value as Record<string, unknown>;
    const allowed: readonly unknown[] = key === 'role' ? roles : statuses;
    if (allowed.includes(before) && allowed.includes(after)) return { before, after };
    return undefined;
  }
  if (key === 'latencyMs') return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  if (key === 'hasApiKey') return typeof value === 'boolean' ? value : undefined;
  if (value === null && (key === 'previousVersionId' || key === 'endsAt')) return null;
  if (typeof value !== 'string') return undefined;
  if (key === 'startsAt' || key === 'endsAt') return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
  if (key === 'errorCode') return /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;
  return /^[A-Za-z0-9_.:/-]{1,256}$/.test(value) ? value : undefined;
}

export async function writeAdminAuditEvent(tx: AuditTransaction, event: AuditEventInput): Promise<void> {
  if (!Object.hasOwn(fields, event.action)) throw new Error('Unknown admin audit action');
  const data = event.changes as Record<string, unknown> | undefined;
  const changes: Record<string, unknown> = {};
  for (const key of fields[event.action]) {
    const value = readField(key, data?.[key]);
    if (value !== undefined) changes[key] = value;
  }
  const reason = actionsWithReason.has(event.action) ? event.reason?.trim().slice(0, 500) : null;
  await tx.query(
    `INSERT INTO admin_audit_events (actor_id, action, target_id, result, request_id, changes, reason)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [event.actorId, event.action, event.targetId, event.result, event.requestId, JSON.stringify(changes), reason ?? null],
  );
}
