export interface OidcConfig {
  issuer: string
  jwksUrl: URL
  userAudience: string
  adminAudience: string
  adminClientId: string
  adminClientClaim: 'client_id' | 'azp'
}

export function requiredEnv(name: string, env = process.env): string {
  const value = env[name]
  if (!value?.trim() || value !== value.trim()) {
    throw new Error(`${name} must be set without surrounding whitespace`)
  }
  return value
}

function oidcUrl(name: string, value: string, localDevelopment: boolean): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} must be an absolute URL`)
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  const allowed = url.protocol === 'https:' || (localDevelopment && loopback && url.protocol === 'http:')
  if (!allowed || url.username || url.password || url.hash) {
    throw new Error(`${name} must be an HTTPS URL without credentials or a fragment (loopback HTTP is available in development)`)
  }
  return url
}

export function readConfig(env = process.env) {
  const issuer = requiredEnv('OIDC_ISSUER', env)
  const localDevelopment = env.NODE_ENV !== 'production'
  if (oidcUrl('OIDC_ISSUER', issuer, localDevelopment).search) {
    throw new Error('OIDC_ISSUER must not contain a query string')
  }
  const jwksUrl = oidcUrl('OIDC_JWKS_URL', requiredEnv('OIDC_JWKS_URL', env), localDevelopment)
  const userAudience = requiredEnv('OIDC_USER_AUDIENCE', env)
  const adminAudience = requiredEnv('OIDC_ADMIN_AUDIENCE', env)
  const adminClientId = requiredEnv('OIDC_ADMIN_CLIENT_ID', env)
  const adminClientClaim = env.OIDC_ADMIN_CLIENT_CLAIM ?? 'client_id'
  if (new Set([userAudience, adminAudience, adminClientId]).size !== 3) {
    throw new Error('OIDC_USER_AUDIENCE, OIDC_ADMIN_AUDIENCE and OIDC_ADMIN_CLIENT_ID must be distinct')
  }
  if (adminClientClaim !== 'client_id' && adminClientClaim !== 'azp') {
    throw new Error('OIDC_ADMIN_CLIENT_CLAIM must be client_id or azp')
  }
  const port = Number(env.PORT ?? 3000)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535')
  }
  const oidc: OidcConfig = { issuer, jwksUrl, userAudience, adminAudience, adminClientId, adminClientClaim }
  return { oidc, databaseUrl: requiredEnv('DATABASE_URL', env), host: env.HOST ?? '127.0.0.1', port }
}
