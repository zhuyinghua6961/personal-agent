import { readConfig } from '../src/config.js'
import { startLocalJwks } from './local-identity.js'

const { oidc } = readConfig()
const { hostname, port, pathname, protocol, search } = oidc.jwksUrl
if (protocol !== 'http:' || hostname !== '127.0.0.1' || !port || search) {
  throw new Error('dev:jwks requires an explicit loopback HTTP JWKS URL on 127.0.0.1')
}

const identity = await startLocalJwks(Number(port), pathname)
const userToken = await identity.mint({
  iss: oidc.issuer, aud: oidc.userAudience, sub: 'local-user', email: 'user@example.test',
})
const adminToken = await identity.mint({
  iss: oidc.issuer, aud: oidc.adminAudience,
  sub: process.env.BOOTSTRAP_OWNER_SUB ?? 'local-owner', [oidc.adminClientClaim]: oidc.adminClientId,
})
console.log(`Local development JWKS at ${identity.url.href} (tokens expire in 10 minutes)`)
console.log(`export USER_TOKEN='${userToken}'`)
console.log(`export ADMIN_TOKEN='${adminToken}'`)
