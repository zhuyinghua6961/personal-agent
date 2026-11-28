import { stat } from 'node:fs/promises'
import type { RegisterRoutes } from './routes.js'

export const featureNames = ['llm', 'conversations', 'admin-accounts', 'admin-models', 'announcements'] as const

export async function loadFeatureRoutes(): Promise<RegisterRoutes> {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
  const registrars = await Promise.all(featureNames.map(async (name) => {
    const entry = new URL(`./features/${name}/index.${extension}`, import.meta.url)
    try {
      await stat(entry)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }

    const { registerRoutes } = await import(entry.href) as { registerRoutes?: RegisterRoutes }
    return registerRoutes
  }))
  return (groups) => {
    for (const register of registrars) register?.(groups)
  }
}
