import { createHash, randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { readConfig } from '../../config.js';

const { oidc } = readConfig();
const issuer = new URL(oidc.issuer);
if (process.env.NODE_ENV === 'production' || issuer.origin !== oidc.issuer ||
    issuer.protocol !== 'http:' || issuer.hostname !== '127.0.0.1' || !issuer.port ||
    oidc.jwksUrl.href !== new URL('/.well-known/jwks.json', issuer).href) {
  throw new Error('The local identity service requires a loopback HTTP issuer and JWKS');
}
const adminOrigin = process.env.LOCAL_ADMIN_ORIGIN ?? 'http://127.0.0.1:5180';
const userOrigin = process.env.LOCAL_USER_ORIGIN ?? 'http://127.0.0.1:5181';
const userClientId = process.env.LOCAL_USER_CLIENT_ID ?? 'personal-agent-user-web';
if (![adminOrigin, userOrigin].every((origin) => /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) ||
    adminOrigin === userOrigin || [oidc.adminClientId, oidc.adminAudience, oidc.userAudience].includes(userClientId)) {
  throw new Error('Invalid local OIDC clients');
}
const clients = new Map([
  [oidc.adminClientId, { audience: oidc.adminAudience, callback: adminOrigin + '/auth/callback' }],
  [userClientId, { audience: oidc.userAudience, callback: userOrigin + '/auth/callback' }],
]);
const bridgeToken = process.env.INVITATION_BRIDGE_TOKEN ?? 'local-invitation-bridge';
const { publicKey, privateKey } = await generateKeyPair('RS256');
const key = { ...await exportJWK(publicKey), kid: randomUUID(), alg: 'RS256', use: 'sig' };
const app = new Hono();
app.use('*', cors({ origin: (origin) => [adminOrigin, userOrigin].includes(origin) ? origin : undefined }));

const users = new Map([
  ['local-owner', 'owner@example.test'],
  ['local-user', 'user@example.test'],
  ['local-operator', 'operator@example.test'],
]);
const owner = process.env.BOOTSTRAP_OWNER_SUB ?? 'local-owner';
users.set(owner, 'owner@example.test');
type Authorization = { clientId: string; state: string; nonce?: string; challenge: string; expires: number };
const requests = new Map<string, Authorization>();
const codes = new Map<string, Authorization & { subject: string }>();
const challenges = /^[A-Za-z0-9_-]{43}$/;

app.get('/.well-known/openid-configuration', (c) => c.json({
  issuer: issuer.origin, authorization_endpoint: issuer.origin + '/authorize',
  token_endpoint: issuer.origin + '/token', jwks_uri: oidc.jwksUrl.href,
  response_types_supported: ['code'], subject_types_supported: ['public'],
  id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
}));
app.get('/.well-known/jwks.json', (c) => c.json({ keys: [key] }));
app.get('/authorize', (c) => {
  const q = c.req.query();
  const client = clients.get(q.client_id);
  if (!client || q.redirect_uri !== client.callback ||
      q.response_type !== 'code' || q.code_challenge_method !== 'S256' ||
      !challenges.test(q.code_challenge ?? '') || !q.state || q.audience !== client.audience) {
    return c.text('Invalid local authorization request', 400);
  }
  for (const [id, entry] of requests) if (entry.expires <= Date.now()) requests.delete(id);
  const requestId = randomUUID();
  requests.set(requestId, { clientId: q.client_id, state: q.state, nonce: q.nonce,
    challenge: q.code_challenge, expires: Date.now() + 300_000 });
  return c.html(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>本地身份服务</title><style>body{font:16px system-ui;margin:3rem auto;padding:0 1rem;max-width:28rem}
    form{display:grid;gap:12px}button{font:inherit;text-align:left;padding:12px;cursor:pointer}</style>
    <h1>本地身份服务</h1><form method="post" action="/authorize">
    <input type="hidden" name="requestId" value="${requestId}">
    <button name="account" value="owner">所有者 · owner@example.test</button>
    <button name="account" value="operator">运营账号 · operator@example.test</button>
    <button name="account" value="user">普通账号 · user@example.test</button>
    </form></html>`);
});
app.post('/authorize', async (c) => {
  const form = await c.req.parseBody();
  const requestId = String(form.requestId);
  const grant = requests.get(requestId);
  requests.delete(requestId);
  const subjects: Record<string, string> = { owner, operator: 'local-operator', user: 'local-user' };
  const subject = String(form.account);
  if (!grant || grant.expires <= Date.now() || !Object.hasOwn(subjects, subject)) return c.text('Invalid local login', 400);
  for (const [id, entry] of codes) if (entry.expires <= Date.now()) codes.delete(id);
  const code = randomUUID();
  codes.set(code, { ...grant, subject: subjects[subject], expires: Date.now() + 60_000 });
  const destination = new URL(clients.get(grant.clientId)!.callback);
  destination.search = new URLSearchParams({ code, state: grant.state }).toString();
  return c.redirect(destination.href, 303);
});
app.post('/token', async (c) => {
  const form = await c.req.parseBody();
  const code = String(form.code);
  const grant = codes.get(code);
  codes.delete(code);
  const challenge = createHash('sha256').update(String(form.code_verifier)).digest('base64url');
  const client = clients.get(String(form.client_id));
  if (!client || !grant || grant.expires <= Date.now() || challenge !== grant.challenge || form.client_id !== grant.clientId ||
      form.grant_type !== 'authorization_code' || form.redirect_uri !== client.callback) {
    return c.json({ error: 'invalid_grant' }, 400);
  }
  const sign = (audience: string, claims: Record<string, unknown>) => new SignJWT({
    email: users.get(grant.subject), ...claims,
  }).setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setSubject(grant.subject).setIssuer(issuer.origin).setAudience(audience)
    .setIssuedAt().setExpirationTime('15m').sign(privateKey);
  const access_token = await sign(client.audience, { [oidc.adminClientClaim]: grant.clientId, jti: randomUUID() });
  const id_token = await sign(grant.clientId, grant.nonce ? { nonce: grant.nonce } : {});
  c.header('Cache-Control', 'no-store');
  return c.json({ access_token, id_token, expires_in: 900, token_type: 'Bearer' });
});

const invitations = new Map<string, { status: 'sent' | 'accepted' | 'expired'; expires: number }>();
app.use('/bridge/*', async (c, next) => {
  if (c.req.header('Authorization') !== 'Bearer ' + bridgeToken) return c.json({ error: 'forbidden' }, 403);
  await next();
});
app.post('/bridge/invitations', async (c) => {
  const { invitationId, email, expiresAt } = await c.req.json();
  if (typeof invitationId !== 'string' || typeof email !== 'string' || !Number.isFinite(Date.parse(expiresAt))) {
    return c.json({ error: 'invalid_invitation' }, 400);
  }
  if (email.endsWith('@reject.example.test')) return c.json({ status: 'failed' });
  if (!invitations.has(invitationId)) invitations.set(invitationId, { status: 'sent', expires: Date.parse(expiresAt) });
  return c.json({ status: 'sent', providerInvitationId: invitationId });
});
app.get('/bridge/invitations/:id', (c) => {
  // A restarted local stub may have lost its in-memory state. Existing jobs can still expire in PostgreSQL.
  const invitation = invitations.get(c.req.param('id'));
  const status = invitation?.status === 'sent' && invitation.expires <= Date.now() ? 'expired' : invitation?.status ?? 'sent';
  return c.json({ status });
});
app.post('/bridge/invitations/:id/accept', (c) => {
  const invitation = invitations.get(c.req.param('id'));
  if (!invitation || invitation.expires <= Date.now()) return c.json({ error: 'invitation_unavailable' }, 404);
  invitation.status = 'accepted';
  return c.json({ status: invitation.status });
});

serve({ fetch: app.fetch, hostname: issuer.hostname, port: Number(issuer.port) }, () => {
  console.log(`Local identity listening at ${issuer.origin}`);
});
