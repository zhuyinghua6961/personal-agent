import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { readConfig } from './config.js'
import { createPool } from './db.js'
import { loadFeatureRoutes } from './features.js'

async function main() {
  const { oidc, databaseUrl, host, port } = readConfig()
  const db = createPool(databaseUrl)
  try {
    await db.query('SELECT 1 FROM accounts LIMIT 0')
    const registerRoutes = await loadFeatureRoutes()
    const app = createApp({ db, oidc, registerRoutes })
    const server = serve({ fetch: app.fetch, hostname: host, port }, (info) => {
      console.log(`Backend listening at http://${host}:${info.port}`)
    })
    server.once('error', (error: NodeJS.ErrnoException) => {
      console.error('Backend server failed', { errorCode: error.code })
      process.exitCode = 1
      void db.end()
    })
    const shutdown = () => server.close(() => { void db.end() })
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  } catch (error) {
    await db.end()
    throw error
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Backend startup failed')
  process.exitCode = 1
})
