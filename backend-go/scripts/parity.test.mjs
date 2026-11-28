import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { until } from '../../deploy/local/support.mjs';
import { accessToken } from './oidc.mjs';
import { localConfig } from './local-config.mjs';

const profiles = process.argv.slice(2);

function api(origin, token) {
  return async (path, status, { method = 'GET', body, headers, code } = {}) => {
    const res = await fetch(origin + path, {
      method, signal: AbortSignal.timeout(10000),
      headers: { ...(token && { Authorization: 'Bearer ' + token }), ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    assert.match(res.headers.get('x-request-id'), /^[a-f0-9-]{36}$/);
    if (code) {
      assert.equal(data.error.code, code);
      assert.equal(data.error.requestId, res.headers.get('x-request-id'));
      assert.equal(typeof data.error.message, 'string');
      if (status === 401) assert.equal(res.headers.get('www-authenticate'), 'Bearer');
    }
    return data;
  };
}

async function sse(origin, path, token, headers = {}, options = {}) {
  const controller = new AbortController();
  const response = await fetch(origin + path, {
    ...options, headers: { Authorization: 'Bearer ' + token, ...headers },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
  });
  if (!response.ok) {
    assert.fail(`${response.status} ${path} ${await response.text()}`);
  }
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.match(response.headers.get('cache-control'), /no-transform/);
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next() {
      while (true) {
        const end = buffer.indexOf('\n\n');
        if (end === -1) {
          const more = await reader.read();
          assert(!more.done, 'SSE ended before the expected frame');
          buffer += decoder.decode(more.value, { stream: true });
          continue;
        }
        const event = {};
        for (const line of buffer.slice(0, end).split('\n')) {
          const index = line.indexOf(':');
          if (index <= 0) continue;
          event[line.slice(0, index)] = line.slice(index + 1).trimStart();
        }
        buffer = buffer.slice(end + 2);
        if (event.data !== undefined) return { ...event, data: JSON.parse(event.data) };
      }
    },
    close() { controller.abort(); },
  };
}

function submits(post, path, status, key, input, code) {
  return post(path, status, { method: 'POST', body: input, headers: { 'Idempotency-Key': key }, code });
}

for (const profile of profiles.length ? profiles : ['go-test', 'ts-test']) {
  test(profile, { timeout: 90000 }, async t => {
    const target = localConfig(profile);
    const [owner, tokenA, tokenB] = await Promise.all([
      accessToken(target, 'admin', 'owner'), accessToken(target, 'user', 'user'), accessToken(target, 'user', 'user'),
    ]);
    const { bridgeToken, runtimeToken, readToken } = JSON.parse(await readFile(join(target.state, 'service-tokens.json'), 'utf8'));
    const admin = api(target.origins.admin, owner);
    const a = api(target.origins.user, tokenA);
    const b = api(target.origins.user, tokenB);
    const direct = api(target.origins.backend);
    const label = randomUUID().slice(0, 8);
    const configPath = '/v1/admin/model-config';
    const idPath = '/v1/admin/accounts/local-user';
    const auth = code => ({ code });
    assert.notEqual(tokenA, owner);
    await a('/v1/me', 200);
    let baseline;
    let published;

    await t.test('audience isolation, last active owner and old token suspension', async () => {
      await direct('/v1/me', 401, auth('UNAUTHENTICATED'));
      await a('/v1/admin/me', 401, auth('UNAUTHENTICATED'));
      await admin('/v1/me', 401, auth('UNAUTHENTICATED'));
      const adminUser = await accessToken(target, 'admin', 'user');
      await api(target.origins.backend, adminUser)('/v1/admin/me', 403, auth('FORBIDDEN'));
      const ownerRow = await admin('/v1/admin/accounts/local-owner', 200);
      await admin('/v1/admin/accounts/local-owner', 409, {
        method: 'PATCH', body: { revision: ownerRow.revision, status: 'suspended', reason: label }, code: 'LAST_ACTIVE_OWNER',
      });
      const user = await admin(idPath, 200);
      const update = status => ({ method: 'PATCH', body: { revision: user.revision, status, reason: label } });
      const suspended = await admin(idPath, 200, update('suspended'));
      try {
        await a('/v1/me', 403, auth('ACCOUNT_SUSPENDED'));
        await b('/v1/events', 403, auth('ACCOUNT_SUSPENDED'));
        await admin(idPath, 409, { ...update('active'), code: 'REVISION_CONFLICT' });
      } finally {
        await admin(idPath, 200, { method: 'PATCH', body: { revision: suspended.revision, status: 'active', reason: label } });
      }
      await a('/v1/me', 200);
      const path = '/v1/admin/audit-events?action=account.update&targetId=local-user&limit=1';
      const first = await admin(path, 200);
      assert.equal(first.items[0].changes.status.after, 'active');
      const second = await admin(path + '&cursor=' + encodeURIComponent(first.nextCursor), 200);
      assert.equal(second.items[0].changes.status.after, 'suspended');
      const accounts = await admin('/v1/admin/accounts?limit=1', 200);
      const next = await admin('/v1/admin/accounts?limit=1&cursor=' + accounts.nextCursor, 200);
      assert.notEqual(accounts.items[0].id, next.items[0].id);
    });

    await t.test('invitation deduplication, send, accept and provider rejection', async () => {
      const path = '/v1/admin/account-invitations';
      const body = { email: `Invited-${label}@example.test` };
      const create = email => admin(path, 202, { method: 'POST', body: { email } });
      const invitation = await create(body.email);
      assert.equal((await create(body.email.toLowerCase())).id, invitation.id);
      const details = () => admin(path + '/' + invitation.id, 200);
      await until('invitation sent', async () => (await details()).status === 'sent');
      const result = await fetch(target.origins.identity + '/bridge/invitations/' + invitation.id + '/accept',
        { method: 'POST', headers: { Authorization: 'Bearer ' + bridgeToken }, signal: AbortSignal.timeout(3000) });
      assert.equal(result.status, 200);
      await until('invitation accepted', async () => (await details()).status === 'accepted');
      const rejected = await create(`${label}@reject.example.test`);
      await until('invitation rejected', async () => (await admin(path + '/' + rejected.id, 200)).status === 'failed');
    });

    await t.test('model draft, credential, smoke test, publish, rollback and service tokens', async () => {
      baseline = await admin(configPath, 200);
      const providers = structuredClone(baseline.activeConfig.providers).map(({ hasApiKey, ...provider }) => provider);
      const original = providers[0].models[0];
      const expected = original.upstreamModel;
      original.upstreamModel = 'changed-' + label;
      original.name = 'Changed ' + label;
      const draft = await admin(configPath + '/draft', 200, { method: 'PUT', body: { revision: baseline.draft.revision, providers } });
      assert.equal(draft.providers[0].hasApiKey, true);
      const secret = await admin(configPath + '/draft/providers/mock-a/credential', 200, {
        method: 'PUT', body: { revision: draft.revision, apiKey: 'local-mock-key' },
      });
      assert.deepEqual(secret, { revision: draft.revision + 1, hasApiKey: true });
      const probe = await admin(configPath + '/draft/tests', 200, {
        method: 'POST', body: { revision: secret.revision, modelId: 'mock-a/chat' },
      });
      assert.equal(probe.ok, true);
      const publishBody = { revision: secret.revision, expectedActiveVersionId: baseline.activeVersionId, reason: label };
      published = await admin(configPath + '/publish', 201, { method: 'POST', body: publishBody });
      assert.equal((await a('/v1/models', 200)).models[0].name, original.name);
      await admin(configPath + '/publish', 409, { method: 'POST', body: publishBody, code: 'REVISION_CONFLICT' });
      const versionEndpoint = '/internal/v1/model-config/versions/' + published.versionId;
      await api(target.origins.backend, runtimeToken)(versionEndpoint, 401, auth('UNAUTHENTICATED'));
      const privateConfig = await api(target.origins.backend, readToken)(versionEndpoint, 200);
      assert.match(privateConfig.providers[0].credentialRef, /^dev:/);
      const internal = await fetch(target.origins.runtime + '/internal/v1/models', { headers: { Authorization: 'Bearer ' + readToken } });
      assert.equal(internal.status, 401);
      await internal.body?.cancel();
      assert(!JSON.stringify(await admin(configPath, 200)).includes('credentialRef'));
      const rollback = await admin(configPath + '/rollback', 201, {
        method: 'POST', body: { targetVersionId: baseline.activeVersionId, expectedActiveVersionId: published.versionId, reason: label },
      });
      assert.deepEqual(Object.keys(rollback), ['versionId']);
      assert.notEqual(rollback.versionId, baseline.activeVersionId);
      const after = await admin(configPath, 200);
      assert.equal(after.activeConfig.providers[0].models[0].upstreamModel, expected);
      const versions = await admin(configPath + '/versions?limit=1', 200);
      assert.equal(versions.items[0].rollbackOf, baseline.activeVersionId);
      assert.equal((await admin(configPath + '/versions?limit=1&cursor=' + versions.nextCursor, 200)).items[0].versionId, published.versionId);
    });

    await t.test('announcement visibility, idempotent read across devices and withdrawal', async () => {
      const path = '/v1/admin/announcements';
      const entity = await admin(path, 201, { method: 'POST', body: { title: label, body: '  announcement  ' } });
      const published = await admin(path + '/' + entity.id + '/publish', 200, { method: 'POST', body: { revision: entity.revision } });
      assert.equal(published.displayStatus, 'live');
      const find = async () => (await b('/v1/announcements', 200)).items.find(item => item.id === entity.id);
      assert.equal((await find()).readAt, null);
      const readPath = '/v1/announcements/' + entity.id + '/read';
      const read = await a(readPath, 200, { method: 'PUT' });
      assert.equal((await find()).readAt, read.readAt);
      assert.deepEqual(await b(readPath, 200, { method: 'PUT' }), read);
      const revoked = await admin(path + '/' + entity.id + '/withdraw', 200, {
        method: 'POST', body: { revision: published.revision, reason: label },
      });
      assert.equal(revoked.displayStatus, 'withdrawn');
      assert.equal(await find(), undefined);
    });

    await t.test('direct chat SSE and missing model', async () => {
      const body = { modelId: 'mock-a/chat', messages: [{ role: 'user', content: label }] };
      await a('/v1/chat/stream', 404, { method: 'POST', body: { ...body, modelId: 'mock-a/missing' }, code: 'MODEL_NOT_FOUND' });
      const stream = await sse(target.origins.user, '/v1/chat/stream', tokenA, { 'Content-Type': 'application/json' },
        { method: 'POST', body: JSON.stringify(body) });
      try {
        assert.equal((await stream.next()).event, 'delta');
      } finally {
        stream.close();
      }
    });

    await t.test('A queues, B receives live, reconnect replays and commits one turn', async () => {
      const path = '/v1/conversations';
      const { lastEventId } = await b(path, 200);
      const live = await sse(target.origins.user, '/v1/events?after=' + lastEventId, tokenB);
      let replay;
      try {
        const c = await a(path, 201, { method: 'POST', body: { title: 'A to B ' + label } });
        const event = await live.next();
        assert.equal(event.event, 'conversation.created');
        assert.equal(event.data.conversation.id, c.id);
        const url = path + '/' + c.id + '/turns';
        const input = { modelId: 'mock-b/chat', content: label };
        const [one, two] = await Promise.all([submits(a, url, 202, label, input), submits(a, url, 202, label, input)]);
        assert.deepEqual(one, two);
        await submits(a, url, 409, label, { ...input, content: 'different' }, 'IDEMPOTENCY_CONFLICT');
        await submits(a, url, 409, label + '-other', input, 'TURN_IN_PROGRESS');
        const queued = await live.next();
        const started = await live.next();
        const delta = await live.next();
        assert.deepEqual([queued.event, started.event, delta.event], ['turn.queued', 'turn.started', 'message.delta']);
        assert.equal(delta.data.assistantMessageId, one.assistantMessageId);
        assert.match(delta.data.text, /Mock B/);
        live.close();
        await until('turn committed while B disconnected', async () => {
          const detail = await b(path + '/' + c.id, 200);
          return detail.messages[1]?.status === 'completed';
        });
        replay = await sse(target.origins.user, '/v1/events?after=invalid', tokenB, { 'Last-Event-ID': delta.id });
        let expected = BigInt(delta.id) + 1n, text = delta.data.text;
        while (true) {
          const event = await replay.next();
          assert.equal(BigInt(event.id), expected++);
          assert.equal(event.data.turnId, one.turnId);
          if (event.event === 'turn.completed') break;
          assert.equal(event.event, 'message.delta');
          text += event.data.text;
        }
        const detail = await a(path + '/' + c.id, 200);
        assert.equal(detail.messages.length, 2);
        assert.equal(detail.messages[1].content, text);
        assert.match(text, /\| complete$/);
        assert.equal(detail.lastEventId, (expected - 1n).toString());
        await b('/v1/events?after=9223372036854775807', 400, auth('INVALID_REQUEST'));
      } finally {
        live.close();
        replay?.close();
      }
    });
  });
}
