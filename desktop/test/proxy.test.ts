import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ApiProxy, planUpstreamRoute, probeServer } from '../src/proxy';
import { SessionStore } from '../src/session';
import { serveStaticAsset } from '../src/static';

function createVault() {
  return {
    isAvailable: () => true,
    encrypt: (plain: string) => Buffer.from(plain).toString('base64'),
    decrypt: (cipher: string) => Buffer.from(cipher, 'base64').toString('utf8'),
  };
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

test('planUpstreamRoute maps auth/account routes and blocks admin routes', () => {
  assert.deepEqual(planUpstreamRoute('POST', '/v1/session/challenge'), {
    kind: 'public',
    upstreamPath: '/v1/mobile/session/challenge',
  });
  assert.deepEqual(planUpstreamRoute('POST', '/v1/session/login'), {
    kind: 'login',
    upstreamPath: '/v1/mobile/session/login',
  });
  assert.deepEqual(planUpstreamRoute('POST', '/v1/account/register/code'), {
    kind: 'public',
    upstreamPath: '/v1/mobile/account/register/code',
  });
  assert.deepEqual(planUpstreamRoute('POST', '/v1/account/change/confirm'), {
    kind: 'auth',
    upstreamPath: '/v1/account/change/confirm',
  });
  assert.equal(planUpstreamRoute('GET', '/v1/admin/accounts').kind, 'blocked');
  assert.equal(planUpstreamRoute('GET', '/v1/admin/email-skill-settings').kind, 'blocked');
  assert.equal(planUpstreamRoute('GET', '/v1/public/conversation-share/x').kind, 'public');
  assert.deepEqual(planUpstreamRoute('GET', '/v1/profile/mailboxes'), {
    kind: 'auth',
    upstreamPath: '/v1/profile/mailboxes',
  });
  assert.deepEqual(planUpstreamRoute('POST', '/v1/conversations/c1/email-drafts/d1/confirm'), {
    kind: 'auth',
    upstreamPath: '/v1/conversations/c1/email-drafts/d1/confirm',
  });
});

test('ApiProxy handles login, admin rejection, header stripping, refresh retry, uploads, and SSE streaming', async () => {
  let activeAccess = 'acc-1';
  let activeRefresh = 'ref-1';
  let refreshCalls = 0;
  let lastSeenHeaders: http.IncomingHttpHeaders = {};
  let lastLoginBody: Record<string, unknown> = {};
  let uploadCalls = 0;
  let lastUploadBody = '';

  const server = http.createServer(async (req, res) => {
    lastSeenHeaders = req.headers;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);

    if (req.method === 'GET' && url.pathname === '/v1/account/capabilities') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ selfServiceEnabled: true }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/mobile/session/login') {
      const data = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      lastLoginBody = data;
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'evil=1; Path=/' });
      if (data.username === 'admin') {
        res.end(JSON.stringify({ path: '/admin/accounts' }));
        return;
      }
      res.end(JSON.stringify({
        accessToken: activeAccess,
        accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        refreshToken: activeRefresh,
        refreshExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        path: '/',
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/mobile/session/refresh') {
      refreshCalls += 1;
      const data = JSON.parse(body.toString('utf8')) as { refreshToken?: string };
      if (data.refreshToken !== activeRefresh) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'TOKEN_REUSED', message: 'reused' } }));
        return;
      }
      activeAccess = 'acc-2';
      activeRefresh = 'ref-2';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        accessToken: activeAccess,
        accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        refreshToken: activeRefresh,
        refreshExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/profile') {
      if (req.headers.authorization !== `Bearer ${activeAccess}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'expired' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ nickname: 'Alice', avatarUrl: '/v1/profile/avatar/1' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/attachments/drafts') {
      uploadCalls += 1;
      if (uploadCalls === 1) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'UNAUTHENTICATED', message: 'expired' } }));
        return;
      }
      lastUploadBody = body.toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: ping\ndata: first\n\n');
      setTimeout(() => {
        res.write('event: ping\ndata: second\n\n');
        res.end();
      }, 30);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/mobile/session/logout') {
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const origin = await listen(server);
  try {
    const probed = await probeServer(origin, false);
    assert.deepEqual(probed, { ok: true, origin, selfServiceEnabled: true });

    const store = new SessionStore(createVault(), () => undefined);
    const proxy = new ApiProxy(() => ({ origin, allowInsecureLoopbackTls: false }), store);

    // Admin login rejected with 403 and no tokens stored.
    const adminRes = await proxy.handle(new Request('app://personal-agent/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'pw', code: '123456', challengeId: 'c1', adminPath: '/admin/accounts' }),
    }));
    assert.equal(adminRes.status, 403);
    assert.equal('adminPath' in lastLoginBody, false);
    assert.equal(store.hasSession(), false);

    // Normal user login captures tokens without exposing them to renderer or storing Set-Cookie.
    const loginRes = await proxy.handle(new Request('app://personal-agent/v1/session/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'app://personal-agent', cookie: '__Host-personal_agent=leak' },
      body: JSON.stringify({ username: 'alice', password: 'pw', code: '123456', challengeId: 'c1', adminPath: '/admin/accounts' }),
    }));
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.headers.get('set-cookie'), null);
    const loginData = await loginRes.json() as Record<string, unknown>;
    assert.deepEqual(loginData, { path: '/' });
    assert.equal('accessToken' in loginData, false);

    // Authenticated request strips cookie/origin/referer and injects Bearer.
    const profileRes = await proxy.handle(new Request('app://personal-agent/v1/profile', {
      headers: { cookie: 'bad=1', origin: 'app://personal-agent', referer: 'app://personal-agent/' },
    }));
    assert.equal(profileRes.status, 200);
    assert.equal(lastSeenHeaders.cookie, undefined);
    assert.equal(lastSeenHeaders.origin, undefined);
    assert.equal(lastSeenHeaders.referer, undefined);
    assert.equal(lastSeenHeaders.authorization, 'Bearer acc-1');

    // Multipart / body upload retries once cleanly after 401 refresh.
    const uploadRes = await proxy.handle(new Request('app://personal-agent/v1/attachments/drafts', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello-attachment',
    }));
    assert.equal(uploadRes.status, 200);
    assert.equal(refreshCalls, 1);
    assert.equal(uploadCalls, 2);
    assert.equal(lastUploadBody, 'hello-attachment');

    // SSE stream yields incremental chunks before response ends.
    const sseRes = await proxy.handle(new Request('app://personal-agent/v1/events?after=0'));
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /data: first/);
    let rest = '';
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      rest += new TextDecoder().decode(next.value);
    }
    assert.match(rest, /data: second/);

    // Destination check returns 200 {"path": "/"} when authenticated, 401 after logout.
    assert.equal((await proxy.handle(new Request('app://personal-agent/v1/session/destination'))).status, 200);
    assert.equal((await proxy.handle(new Request('app://personal-agent/v1/session/logout', { method: 'POST' }))).status, 204);
    assert.equal(store.hasSession(), false);
    assert.equal((await proxy.handle(new Request('app://personal-agent/v1/session/destination'))).status, 401);
  } finally {
    await close(server);
  }
});

test('serveStaticAsset handles SPA fallback, /s route, MIME types, and blocks path traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-desktop-static-'));
  try {
    mkdirSync(join(root, 'assets'), { recursive: true });
    writeFileSync(join(root, 'index.html'), '<html>user</html>');
    writeFileSync(join(root, 'share.html'), '<html>share</html>');
    writeFileSync(join(root, 'assets', 'pdf.wasm'), Buffer.from([0, 97, 115, 109]));

    assert.equal(serveStaticAsset(root, '/', true).body.toString(), '<html>user</html>');
    assert.equal(serveStaticAsset(root, '/register', true).body.toString(), '<html>user</html>');
    assert.equal(serveStaticAsset(root, '/s', true).body.toString(), '<html>share</html>');
    const wasm = serveStaticAsset(root, '/assets/pdf.wasm', true);
    assert.equal(wasm.status, 200);
    assert.equal(wasm.contentType, 'application/wasm');
    assert.equal(serveStaticAsset(root, '/../../etc/passwd', true).status, 403);
    assert.equal(serveStaticAsset(root, '/%2e%2e/secret', true).status, 403);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
