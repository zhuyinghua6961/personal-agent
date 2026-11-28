import { once } from 'node:events'
import { createServer } from 'node:http'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import type { JWTPayload } from 'jose'

export async function createLocalSigner(algorithm: 'RS256' | 'ES256' = 'RS256') {
  const { publicKey, privateKey } = await generateKeyPair(algorithm)
  const kid = `local-${algorithm}`
  const jwk = { ...await exportJWK(publicKey), kid, alg: algorithm, use: 'sig' }
  return {
    jwk,
    mint: (payload: JWTPayload, keyId = kid) => new SignJWT({
      exp: Math.floor(Date.now() / 1000) + 600,
      ...payload,
    }).setIssuedAt().setProtectedHeader({ alg: algorithm, kid: keyId, typ: 'at+jwt' }).sign(privateKey),
  }
}

export async function startLocalJwks(port = 0, path = '/.well-known/jwks.json') {
  const rsa = await createLocalSigner()
  const ec = await createLocalSigner('ES256')
  const body = JSON.stringify({ keys: [rsa.jwk, ec.jwk] })
  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === path) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(body)
    } else {
      response.writeHead(404).end()
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Local JWKS has no TCP address')
  const origin = `http://127.0.0.1:${address.port}`
  return {
    origin,
    url: new URL(path, origin),
    mint: rsa.mint,
    mintEs256: ec.mint,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
  }
}
