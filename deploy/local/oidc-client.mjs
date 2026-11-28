import { assert } from './support.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { oidc } from './settings.mjs';
import { captchaAnswer, localPassword } from './login-form.mjs';

export async function localAccessToken(client, account) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomUUID();
  const redirect = client.origin + '/auth/callback';
  const url = new URL('/authorize', oidc.issuer);
  url.search = new URLSearchParams({
    client_id: client.clientId, redirect_uri: redirect, response_type: 'code', scope: 'openid profile email',
    state, audience: client.audience, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  const page = await fetch(url, { signal: AbortSignal.timeout(3000) });
  const html = await page.text();
  const requestId = html.match(/name="requestId" value="([^"]+)"/)?.[1];
  assert(page.ok && requestId, 'OIDC authorization form unavailable');
  const login = await fetch(url.origin + url.pathname, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(3000),
    body: new URLSearchParams({ requestId, username: account + '@example.test', password: localPassword, captcha: captchaAnswer(html) }),
  });
  assert(login.status === 303, `OIDC login returned ${login.status}`);
  const callback = new URL(login.headers.get('location'));
  assert(callback.origin + callback.pathname === redirect && callback.searchParams.get('state') === state,
    'OIDC callback did not match this authorization');
  const exchange = await fetch(new URL('/token', oidc.issuer), {
    method: 'POST', signal: AbortSignal.timeout(3000),
    body: new URLSearchParams({ grant_type: 'authorization_code', code: callback.searchParams.get('code'),
      client_id: client.clientId, redirect_uri: redirect, code_verifier: verifier }),
  });
  assert(exchange.ok, `OIDC token exchange returned ${exchange.status}`);
  const { access_token: token } = await exchange.json();
  assert(token, 'OIDC access token missing');
  return token;
}
