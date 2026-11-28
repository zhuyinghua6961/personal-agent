import { bootstrapOwner } from './accounts.js'
import { requiredEnv } from './config.js'
import { createPool } from './db.js'
import { runMigrations } from './migrate.js'

async function main() {
  const command = process.argv[2]
  if (command !== 'migrate' && command !== 'bootstrap-owner') {
    throw new Error('Usage: cli.ts migrate | bootstrap-owner')
  }
  const db = createPool(requiredEnv('DATABASE_URL'))
  try {
    if (command === 'migrate') {
      const applied = await runMigrations(db)
      console.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'No pending migrations')
    } else {
      const result = await bootstrapOwner(db, requiredEnv('BOOTSTRAP_OWNER_SUB'))
      console.log(result === 'created' ? 'Initial owner provisioned' : 'Initial owner already active')
    }
  } finally {
    await db.end()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Database command failed')
  process.exitCode = 1
})
