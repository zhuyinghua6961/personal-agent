import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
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

const owner = process.env.BOOTSTRAP_OWNER_SUB ?? 'local-owner';
const users = new Map([
  [owner, 'owner@example.test'],
  ['local-user', 'user@example.test'],
  ['local-operator', 'operator@example.test'],
]);
type Authorization = { clientId: string; state: string; nonce?: string; challenge: string; expires: number };
const requests = new Map<string, Authorization>();
const codes = new Map<string, Authorization & { subject: string }>();
const challenges = /^[A-Za-z0-9_-]{43}$/;
const captcha = new Map<string, string>();
const sso = new Map<string, { subject: string; expires: number }>();
const sessionLifetime = 3600;
const cookie = { path: '/authorize', httpOnly: true, sameSite: 'Lax' as const };
const password = createHash('sha256').update(process.env.LOCAL_LOGIN_PASSWORD ?? 'LocalAgent-2026!').digest();
const segments = ['0,1 8,1', '9,2 9,8', '9,10 9,16', '0,17 8,17', '-1,10 -1,16', '-1,2 -1,8', '0,9 8,9'];
const digits = ['012345', '12', '01643', '01236', '5612', '05623', '056234', '012', '0123456', '012356'];

function loginForm(c: Context, grant: Authorization, message = '') {
  for (const [id, entry] of requests) if (entry.expires <= Date.now()) {
    requests.delete(id);
    captcha.delete(id);
  }
  const requestId = randomUUID();
  const answer = String(randomInt(0, 10_000)).padStart(4, '0');
  requests.set(requestId, grant);
  captcha.set(requestId, answer);
  const image = [...answer].map((digit, index) => `<g transform="translate(${12 + index * 22} 8)">${[...digits[Number(digit)]]
    .map((segment) => `<polyline points="${segments[Number(segment)]}"/>`).join('')}</g>`).join('');
  c.header('Cache-Control', 'no-store');
  const callback = clients.get(grant.clientId)!.callback;
  c.header('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${callback}; frame-ancestors 'none'`);
  return c.html(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>登录 · Personal Agent</title><style>
    *{box-sizing:border-box}body{margin:0;background:#f5f6f5;color:#202b27;font:15px system-ui;min-height:100dvh;display:grid;place-items:center;padding:20px}
    main{width:min(100%,380px);background:white;border:1px solid #dce2df;border-radius:8px;padding:28px}
    h1{font-size:24px;margin:4px 0 22px}p{margin:0}form,label{display:grid;gap:8px}form{gap:16px}
    input,button{width:100%;min-height:40px;border:1px solid #aebcb5;border-radius:5px;padding:8px 10px;font:inherit}
    button{cursor:pointer;background:#215748;color:white;border-color:#215748}.challenge{display:grid;grid-template-columns:minmax(0,1fr) 100px;gap:8px;align-items:end}
    .refresh{background:#f3f6f4;color:#215748;border-color:#dce2df}.error{color:#982d33}.brand{font-weight:650;color:#215748}
    </style><main><p class="brand">Personal Agent</p><h1>登录</h1><form method="post" action="/authorize">
    ${message ? `<p class="error" role="alert">${message}</p>` : ''}
    <input type="hidden" name="requestId" value="${requestId}">
    <label>用户名<input name="username" autocomplete="username" required maxlength="200"></label>
    <label>密码<input type="password" name="password" autocomplete="current-password" required maxlength="200"></label>
    <div class="challenge"><label>数字验证码<input name="captcha" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required></label>
    <button class="refresh" name="refresh" value="1" formnovalidate title="刷新数字验证码" aria-label="刷新数字验证码">
    <svg role="img" aria-label="四位数字验证码" viewBox="0 0 100 34" width="76" height="25" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">${image}</svg></button></div>
    <button>登录</button></form></main></html>`, message ? 400 : 200);
}

function authorize(c: Context, grant: Authorization, subject?: string) {
  const destination = new URL(clients.get(grant.clientId)!.callback);
  if (subject) {
    for (const [id, entry] of codes) if (entry.expires <= Date.now()) codes.delete(id);
    const code = randomUUID();
    codes.set(code, { ...grant, subject, expires: Date.now() + 60_000 });
    destination.searchParams.set('code', code);
  } else {
    destination.searchParams.set('error', 'login_required');
  }
  c.header('Cache-Control', 'no-store');
  destination.searchParams.set('state', grant.state);
  return c.redirect(destination.href, 303);
}

app.get('/.well-known/openid-configuration', (c) => c.json({
  issuer: issuer.origin, authorization_endpoint: issuer.origin + '/authorize',
  token_endpoint: issuer.origin + '/token', jwks_uri: oidc.jwksUrl.href,
  end_session_endpoint: issuer.origin + '/authorize/logout',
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
  const grant = { clientId: q.client_id, state: q.state, nonce: q.nonce,
    challenge: q.code_challenge, expires: Date.now() + 300_000 };
  const session = sso.get(getCookie(c, 'pa_sso') ?? '');
  if (q.prompt !== 'login' && session && session.expires > Date.now()) return authorize(c, grant, session.subject);
  if (q.prompt === 'none') return authorize(c, grant);
  return loginForm(c, grant);
});
app.post('/authorize', async (c) => {
  const form = await c.req.parseBody();
  const requestId = String(form.requestId);
  const grant = requests.get(requestId);
  const answer = captcha.get(requestId);
  requests.delete(requestId);
  captcha.delete(requestId);
  if (!grant || grant.expires <= Date.now()) return c.text('登录请求已过期，请返回统一入口重新登录。', 400);
  if (form.refresh === '1') return loginForm(c, grant);
  if (form.captcha !== answer) return loginForm(c, grant, '数字验证码有误，请重试。');
  const username = String(form.username).trim().toLowerCase();
  const subject = [...users].find(([, email]) => email === username)?.[0];
  const provided = createHash('sha256').update(String(form.password)).digest();
  if (!timingSafeEqual(password, provided) || !subject) return loginForm(c, grant, '用户名或密码有误，请重试。');
  for (const [id, session] of sso) if (session.expires <= Date.now()) sso.delete(id);
  sso.delete(getCookie(c, 'pa_sso') ?? '');
  const id = randomUUID();
  sso.set(id, { subject, expires: Date.now() + sessionLifetime * 1000 });
  setCookie(c, 'pa_sso', id, { ...cookie, maxAge: sessionLifetime });
  return authorize(c, grant, subject);
});
app.get('/authorize/logout', (c) => {
  sso.delete(getCookie(c, 'pa_sso') ?? '');
  deleteCookie(c, 'pa_sso', cookie);
  c.header('Cache-Control', 'no-store');
  const target = c.req.query('post_logout_redirect_uri');
  return c.redirect([adminOrigin, userOrigin].some((origin) => target === origin + '/?signedOut=1' || target === origin + '/')
    ? target! : userOrigin + '/?signedOut=1', 303);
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
