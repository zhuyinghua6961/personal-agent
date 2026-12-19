import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionStore, type PersistedSession, type SecretVault } from '../src/session';

function memoryVault(available = true): SecretVault {
  return {
    isAvailable: () => available,
    encrypt: (plain) => `enc:${Buffer.from(plain).toString('base64')}`,
    decrypt: (cipher) => {
      if (!cipher.startsWith('enc:')) throw new Error('corrupt');
      return Buffer.from(cipher.slice(4), 'base64').toString('utf8');
    },
  };
}

test('SessionStore persists encrypted refresh token only when vault is available', () => {
  let persisted: PersistedSession = {};
  const now = 1_000_000;
  const store = new SessionStore(memoryVault(true), (s) => { persisted = s; }, () => now);

  store.setTokens({
    accessToken: 'acc-1',
    accessExpiresAt: now + 60_000,
    refreshToken: 'ref-1',
    refreshExpiresAt: now + 86_400_000,
  });
  assert.ok(persisted.encryptedRefreshToken?.startsWith('enc:'));
  assert.equal(persisted.encryptedRefreshToken?.includes('ref-1'), false);

  const restored = new SessionStore(memoryVault(true), (s) => { persisted = s; }, () => now);
  restored.restore(persisted);
  assert.equal(restored.getAccessToken(), undefined);
  assert.equal(restored.getRefreshToken(), 'ref-1');
  assert.equal(restored.shouldProactivelyRefresh(), true);

  let plaintextPersisted: PersistedSession = { encryptedRefreshToken: 'stale' };
  const noKeychain = new SessionStore(memoryVault(false), (s) => { plaintextPersisted = s; }, () => now);
  noKeychain.setTokens({
    accessToken: 'acc-2',
    accessExpiresAt: now + 60_000,
    refreshToken: 'ref-2',
    refreshExpiresAt: now + 86_400_000,
  });
  assert.deepEqual(plaintextPersisted, {});
  assert.equal(noKeychain.getRefreshToken(), 'ref-2');
});

test('SessionStore coalesces concurrent refreshes into a single flight', async () => {
  const now = 1_000_000;
  const store = new SessionStore(memoryVault(true), () => undefined, () => now);
  store.setTokens({
    accessToken: 'old-acc',
    accessExpiresAt: now + 10_000,
    refreshToken: 'old-ref',
    refreshExpiresAt: now + 86_400_000,
  });

  let calls = 0;
  const run = () =>
    store.runSingleFlightRefresh(async (refreshToken, epoch) => {
      calls += 1;
      assert.equal(refreshToken, 'old-ref');
      await new Promise((r) => setTimeout(r, 20));
      return store.setTokens(
        {
          accessToken: 'new-acc',
          accessExpiresAt: now + 3_600_000,
          refreshToken: 'new-ref',
          refreshExpiresAt: now + 86_400_000,
        },
        epoch,
      );
    });

  const results = await Promise.all([run(), run(), run()]);
  assert.deepEqual(results, [true, true, true]);
  assert.equal(calls, 1);
  assert.equal(store.getAccessToken(), 'new-acc');
  assert.equal(store.getRefreshToken(), 'new-ref');
});

test('SessionStore drops stale refresh result after clear()', async () => {
  const now = 1_000_000;
  const store = new SessionStore(memoryVault(true), () => undefined, () => now);
  store.setTokens({
    accessToken: 'acc',
    accessExpiresAt: now + 10_000,
    refreshToken: 'ref',
    refreshExpiresAt: now + 86_400_000,
  });

  const refreshPromise = store.runSingleFlightRefresh(async (_rt, epoch) => {
    await new Promise((r) => setTimeout(r, 25));
    return store.setTokens(
      {
        accessToken: 'stale-acc',
        accessExpiresAt: now + 60_000,
        refreshToken: 'stale-ref',
        refreshExpiresAt: now + 60_000,
      },
      epoch,
    );
  });
  store.clear();
  assert.equal(await refreshPromise, false);
  assert.equal(store.hasSession(), false);
});
