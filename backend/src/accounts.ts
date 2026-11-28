import type { Pool, PoolClient } from 'pg'
import { withTransaction } from './db.js'

export type AccountRole = 'user' | 'operator' | 'owner'
export type AccountStatus = 'active' | 'suspended'

export interface Account {
  id: string
  email: string | null
  role: AccountRole
  status: AccountStatus
  revision: number
  createdAt: Date
  updatedAt: Date
  lastLoginAt: Date | null
}

const accountFields = `id, email, role, status, revision,
  created_at AS "createdAt", updated_at AS "updatedAt", last_login_at AS "lastLoginAt"`

export async function getOrCreateAccount(db: Pool, id: string, email: string | null): Promise<Account> {
  const select = () => db.query<Account>(`SELECT ${accountFields} FROM accounts WHERE id = $1`, [id])
  const existing = (await select()).rows[0]
  if (existing && (existing.status === 'suspended' || email === null || existing.email !== null)) {
    return existing
  }

  const saved = await db.query<Account>(`
    INSERT INTO accounts (id, email) VALUES ($1, $2)
    ON CONFLICT (id) DO UPDATE SET
      email = EXCLUDED.email, updated_at = now(), revision = accounts.revision + 1
    WHERE accounts.status = 'active' AND EXCLUDED.email IS NOT NULL AND accounts.email IS NULL
    RETURNING ${accountFields}
  `, [id, email])
  // A concurrent first login or account update may have already supplied the current row.
  const account = saved.rows[0] ?? (await select()).rows[0]
  if (!account) throw new Error('Account was missing after provisioning')
  return account
}

export async function lockOwnerChanges(client: PoolClient): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(1789031572, 2)')
}

export async function bootstrapOwner(db: Pool, id: string): Promise<'created' | 'already-initialized'> {
  if (!id.trim() || !id.isWellFormed() || id.includes('\0')) {
    throw new Error('Owner subject must be a valid nonblank identifier')
  }

  return withTransaction(db, async (client) => {
    await lockOwnerChanges(client)
    const owners = await client.query<Pick<Account, 'id' | 'status'>>(
      "SELECT id, status FROM accounts WHERE role = 'owner'",
    )
    if (owners.rows.some((owner) => owner.id === id && owner.status === 'active')) {
      return 'already-initialized'
    }
    if (owners.rows.length > 0) throw new Error('An owner already exists')

    const promoted = await client.query(`
      INSERT INTO accounts (id, role) VALUES ($1, 'owner')
      ON CONFLICT (id) DO UPDATE SET
        role = 'owner', updated_at = now(), revision = accounts.revision + 1
      WHERE accounts.status = 'active'
    `, [id])
    if (promoted.rowCount !== 1) throw new Error('A suspended account cannot be bootstrapped as owner')
    return 'created'
  })
}
