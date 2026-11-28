import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startLocalJwks } from '../scripts/local-identity.js';
import { bootstrapOwner } from '../src/accounts.js';
import { createApp } from '../src/app.js';
import { createPool, withTransaction } from '../src/db.js';
import { registerRoutes, writeAdminAuditEvent, type AuditEventInput } from '../src/features/admin-accounts/index.js';
import { runMigrations } from '../src/migrate.js';

const dbUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
test('admin accounts, historical invitations and audit against PostgreSQL', { skip: !dbUrl }, async (t) => {
  const main = createPool(dbUrl!);
  t.after(() => main.end());
  const schema = 'test_admin_' + randomUUID().replaceAll('-', '');
  await main.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(dbUrl!);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  const db = createPool(scoped.href);
  t.after(async () => {
    await db.end();
    const cleanup = createPool(dbUrl!);
    try { await cleanup.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { await cleanup.end(); }
  });
  const identity = await startLocalJwks();
  t.after(() => identity.close());
  const oidc = {
    issuer: identity.origin, jwksUrl: identity.url, userAudience: 'user-api', adminAudience: 'admin-api',
    adminClientId: 'admin-client', adminClientClaim: 'client_id' as const,
  };
  await runMigrations(db);
  await bootstrapOwner(db, 'owner-a');
  const app = createApp({ db, oidc, registerRoutes });
  const token = (sub: string, admin = true, client = oidc.adminClientId) => identity.mint({
    iss: oidc.issuer, sub, aud: admin ? oidc.adminAudience : oidc.userAudience, client_id: client, email: sub + '@example.test',
  });
  const [owner, user, userAdmin, wrongClient, operator, ownerB] = await Promise.all([
    token('owner-a'), token('user-a', false), token('user-a'), token('owner-a', true, 'user-client'),
    token('operator-a'), token('owner-b'),
  ]);
  const call = (path: string, access: string, method = 'GET', body?: object) => app.request('/v1' + path, {
    method,
    headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const status = async (response: Response, expected: number, code?: string) => {
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    if (code) {
      assert.equal(body.error.code, code);
      assert.equal(body.error.requestId, response.headers.get('X-Request-Id'));
    }
    return body;
  };
  const change = (id: string, access: string, revision: number, fields: object) =>
    call('/admin/accounts/' + id, access, 'PATCH', { revision, reason: 'Integration test', ...fields });

  await t.test('checks token audience, client and current database role', async () => {
    await status(await call('/admin/me', user), 401, 'UNAUTHENTICATED');
    await status(await call('/admin/me', wrongClient), 401, 'UNAUTHENTICATED');
    await status(await call('/me', owner), 401, 'UNAUTHENTICATED');
    await status(await call('/admin/me', userAdmin), 403, 'FORBIDDEN');
    await status(await call('/admin/me', operator), 403, 'FORBIDDEN');
    assert.equal((await status(await call('/admin/me', owner), 200)).role, 'owner');
    assert.equal((await status(await change('operator-a', owner, 1, { role: 'operator' }), 200)).role, 'operator');
    assert.equal((await status(await call('/admin/accounts/user-a', operator), 200)).lastLoginAt, null);
    await status(await change('user-a', operator, 1, { status: 'suspended' }), 403, 'FORBIDDEN');
    await status(await call('/admin/account-invitations', operator, 'POST', { email: 'guest@example.test' }), 403, 'FORBIDDEN');
    await status(await call('/admin/audit-events', operator), 403, 'FORBIDDEN');
    const first = await status(await call('/admin/accounts?status=active&q=EXAMPLE.TEST&limit=1', operator), 200);
    const second = await status(await call('/admin/accounts?status=active&q=EXAMPLE.TEST&limit=1&cursor=' + first.nextCursor, operator), 200);
    assert.notEqual(first.items[0].id, second.items[0].id);
    await status(await call('/admin/accounts?cursor=invalid', operator), 400, 'INVALID_REQUEST');
  });

  await t.test('suspends and restores old tokens, with revision checks', async () => {
    const suspended = await status(await change('user-a', owner, 1, { status: 'suspended' }), 200);
    await status(await call('/me', user), 403, 'ACCOUNT_SUSPENDED');
    await status(await call('/admin/me', userAdmin), 403, 'ACCOUNT_SUSPENDED');
    await status(await change('user-a', owner, 1, { status: 'active' }), 409, 'REVISION_CONFLICT');
    await status(await change('user-a', owner, suspended.revision, { status: 'suspended' }), 409, 'INVALID_STATUS_TRANSITION');
    await status(await change('user-a', owner, suspended.revision, { status: 'active' }), 200);
    await status(await call('/me', user), 200);
  });

  await t.test('rejects new invitations and keeps historical lookups owner-only', async () => {
    await status(await call('/admin/account-invitations', owner, 'POST', { email: 'guest@example.test' }),
      410, 'INVITATIONS_RETIRED');
    const id = 'a843711a-af1f-4a70-8d9b-9ef3b950a7eb';
    await db.query("INSERT INTO account_invitations (id, email, status) VALUES ($1, 'guest@example.test', 'accepted')", [id]);
    const path = '/admin/account-invitations/' + id;
    assert.equal((await status(await call(path, owner), 200)).status, 'accepted');
    await status(await call(path, operator), 403, 'FORBIDDEN');
    const guest = await token('guest', false);
    await status(await call('/me', guest), 200);
    assert.equal((await status(await call('/admin/accounts/guest', owner), 200)).role, 'user');
  });

  await t.test('protects the last owner across concurrent suspension and demotion', async () => {
    await status(await change('owner-a', owner, 2, { status: 'suspended' }), 409, 'LAST_ACTIVE_OWNER');
    await status(await call('/admin/me', ownerB), 403, 'FORBIDDEN');
    const second = await status(await change('owner-b', owner, 1, { role: 'owner' }), 200);
    const changes = await Promise.all([
      change('owner-a', owner, 2, { role: 'user' }),
      change('owner-b', ownerB, second.revision, { status: 'suspended' }),
    ]);
    assert.deepEqual(changes.map((value) => value.status).sort(), [200, 409]);
    assert.equal((await changes.find((value) => value.status === 409)!.json()).error.code, 'LAST_ACTIVE_OWNER');
    assert.equal((await db.query("SELECT 1 FROM accounts WHERE role = 'owner' AND status = 'active'")).rowCount, 1);
  });

  await t.test('filters and pages audit, redacts metadata and rolls back with the caller', async () => {
    const effective = (await db.query("SELECT id FROM accounts WHERE role = 'owner' AND status = 'active'")).rows[0].id;
    const access = effective === 'owner-a' ? owner : ownerB;
    const event: AuditEventInput = {
      action: 'model_config.credential_update', actorId: effective, requestId: 'test-audit-write',
      result: 'success', targetId: 'provider',
      changes: { providerId: 'provider', hasApiKey: true },
    };
    Object.assign(event.changes!, { apiKey: 'hidden value', credentialRef: 'hidden reference', errorCode: 'raw upstream failure' });
    await withTransaction(db, (tx) => writeAdminAuditEvent(tx, event));
    await assert.rejects(withTransaction(db, async (tx) => {
      await writeAdminAuditEvent(tx, { ...event, targetId: 'rolled-back' });
      throw new Error('roll back');
    }), /roll back/);
    const results = await status(await call('/admin/audit-events?action=model_config.credential_update&targetId=provider&actorId=' + effective, access), 200);
    assert.equal(results.items.length, 1);
    assert.deepEqual(results.items[0].changes, { providerId: 'provider', hasApiKey: true });
    const missing = await status(await call('/admin/audit-events?targetId=rolled-back', access), 200);
    assert.deepEqual(missing.items, []);
    const first = await status(await call('/admin/audit-events?action=account.update&limit=1', access), 200);
    const second = await status(await call('/admin/audit-events?action=account.update&limit=1&cursor=' + first.nextCursor, access), 200);
    assert.notEqual(first.items[0].id, second.items[0].id);
    assert.ok(first.items[0].createdAt >= second.items[0].createdAt);
    await assert.rejects(db.query("DELETE FROM admin_audit_events WHERE target_id = 'provider'"), /append-only/);

    await db.query(`CREATE TRIGGER deny_test_insert BEFORE INSERT ON admin_audit_events
      FOR EACH STATEMENT EXECUTE FUNCTION reject_admin_audit_mutation()`);
    try {
      const before = await status(await call('/admin/accounts/user-a', access), 200);
      await status(await change('user-a', access, before.revision, { status: 'suspended' }), 500, 'INTERNAL_ERROR');
      assert.deepEqual(await status(await call('/admin/accounts/user-a', access), 200), before);
    } finally {
      await db.query('DROP TRIGGER deny_test_insert ON admin_audit_events');
    }
  });
});
