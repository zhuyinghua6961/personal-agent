import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export type InvitationStatus = 'pending' | 'sent' | 'accepted' | 'expired' | 'failed';

export interface InvitationProvider {
  // The provider must deduplicate retries using invitationId.
  send(input: { invitationId: string; email: string; expiresAt: Date }): Promise<
    { status: 'sent'; providerInvitationId: string } | { status: 'failed' }
  >;
  getStatus(providerInvitationId: string): Promise<Exclude<InvitationStatus, 'pending'>>;
}

export function startInvitationWorker(
  db: Pool,
  provider: InvitationProvider,
  options: { intervalMs?: number; onError?: (error: unknown) => void; keepAlive?: boolean } = {},
): () => Promise<void> {
  let active: Promise<void> | undefined;
  const tick = () => {
    active ??= processInvitation(db, provider)
      .catch(options.onError ?? (() => {}))
      .finally(() => { active = undefined; });
  };
  const timer = setInterval(tick, options.intervalMs ?? 1_000);
  if (!options.keepAlive) timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await active;
  };
}

type Work = {
  id: string;
  email: string;
  status: 'pending' | 'sent';
  expires_at: Date;
  provider_invitation_id: string | null;
};

export async function processInvitation(db: Pool, provider: InvitationProvider): Promise<void> {
  const lease = randomUUID();
  const { rows: [item] } = await db.query<Work>(
    `WITH due AS (
       SELECT id FROM account_invitations
       WHERE status IN ('pending', 'sent') AND next_attempt_at <= now()
         AND (lease_expires_at IS NULL OR lease_expires_at <= now())
       ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE account_invitations i SET lease_token = $1, lease_expires_at = now() + interval '1 minute'
     FROM due WHERE i.id = due.id RETURNING i.*`,
    [lease],
  );
  if (!item) return;

  let status: InvitationStatus;
  let providerId = item.provider_invitation_id;
  try {
    if (item.status === 'sent' && providerId) {
      status = await provider.getStatus(providerId);
      if (status === 'sent' && item.expires_at.getTime() <= Date.now()) status = 'expired';
    } else if (item.expires_at.getTime() <= Date.now()) {
      status = 'expired';
    } else {
      const result = await provider.send({ invitationId: item.id, email: item.email, expiresAt: item.expires_at });
      status = result.status;
      if (result.status === 'sent') providerId = result.providerInvitationId;
    }
  } catch (error) {
    await db.query(
      `UPDATE account_invitations SET lease_token = NULL, lease_expires_at = NULL,
        next_attempt_at = now() + interval '30 seconds' WHERE id = $1 AND lease_token = $2`,
      [item.id, lease],
    );
    throw error;
  }
  await db.query(
    `UPDATE account_invitations SET status = $3, provider_invitation_id = $4,
     lease_token = NULL, lease_expires_at = NULL, next_attempt_at = now() + interval '5 seconds'
     WHERE id = $1 AND lease_token = $2`,
    [item.id, lease, status, providerId],
  );
}
