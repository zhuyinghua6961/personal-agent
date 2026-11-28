import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { captchaAnswer, localPassword } from '../../deploy/local/login-form.mjs';

export async function accessToken(target, group, account) {
  const client = target.clients[group];
  const verifier = randomBytes(32).toString('base64url');
  const state = randomUUID();
  const redirect = client.origin + '/auth/callback';
  const url = new URL('/authorize', target.origins.identity);
  url.search = new URLSearchParams({
    client_id: client.id, redirect_uri: redirect, response_type: 'code', scope: 'openid profile email',
    state, audience: client.audience, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const signal = AbortSignal.timeout(5000);
  const form = await fetch(url, { signal });
  const html = await form.text();
  const requestId = html.match(/name="requestId" value="([^"]+)"/)?.[1];
  assert(form.ok && requestId, 'OIDC login form unavailable');
  const login = await fetch(url.origin + url.pathname, {
    method: 'POST', redirect: 'manual', signal, body: new URLSearchParams({
      requestId, username: account + '@example.test', password: localPassword, captcha: captchaAnswer(html),
    }),
  });
  assert.equal(login.status, 303);
  const callback = new URL(login.headers.get('location'));
  assert.equal(callback.origin + callback.pathname, redirect);
  assert.equal(callback.searchParams.get('state'), state);
  const exchange = await fetch(new URL('/token', url), {
    method: 'POST', signal,
    body: new URLSearchParams({ grant_type: 'authorization_code', code: callback.searchParams.get('code'),
      client_id: client.id, redirect_uri: redirect, code_verifier: verifier }),
  });
  assert.equal(exchange.status, 200);
  return (await exchange.json()).access_token;
}
