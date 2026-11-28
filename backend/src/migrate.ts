import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import type { Pool } from 'pg'
import { withTransaction } from './db.js'

const migrationsDirectory = new URL('../migrations/', import.meta.url)

export async function runMigrations(db: Pool): Promise<string[]> {
  const files = (await readdir(migrationsDirectory)).filter((name) => name.endsWith('.sql')).sort()
  const migrations = await Promise.all(files.map(async (name) => {
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name)) {
      throw new Error(`Invalid migration filename: ${name}`)
    }
    const sql = await readFile(new URL(name, migrationsDirectory), 'utf8')
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') }
  }))

  return withTransaction(db, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(1789031572, 1)')
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `)
    const applied = await client.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')
    const checksums = new Map(applied.rows.map(({ name, checksum }) => [name, checksum]))
    const appliedNow: string[] = []
    for (const { name, sql, checksum } of migrations) {
      if (checksums.has(name)) {
        if (checksums.get(name) !== checksum) throw new Error(`Applied migration has changed: ${name}`)
        continue
      }
      await client.query(sql)
      await client.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)', [name, checksum])
      appliedNow.push(name)
    }
    return appliedNow
  })
}
