import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalBrowserScreenshotStore } from '../src/local-browser-screenshots';

test('LocalBrowserScreenshotStore saves, reads, validates UUIDs, and enforces LRU eviction', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'desktop-browser-shots-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new LocalBrowserScreenshotStore(root, 200);
  const sessionA = randomUUID();
  const sessionB = randomUUID();
  const snap1 = randomUUID();
  const snap2 = randomUUID();
  const snap3 = randomUUID();

  // Reject non-UUID traversal attempts and empty payloads.
  assert.equal(store.save('../escape', snap1, Buffer.from([1, 2, 3])), false);
  assert.equal(store.save(sessionA, '../escape', Buffer.from([1, 2, 3])), false);
  assert.equal(store.save(sessionA, snap1, Buffer.alloc(0)), false);
  assert.equal(store.read('../escape', snap1), null);

  // Save & read roundtrip.
  const payload1 = Buffer.alloc(90, 0xaa);
  const payload2 = Buffer.alloc(90, 0xbb);
  const payload3 = Buffer.alloc(90, 0xcc);
  assert.equal(store.save(sessionA, snap1, payload1), true);
  utimesSync(join(root, sessionA.toLowerCase(), `${snap1.toLowerCase()}.jpg`), 1000, 1000);
  assert.equal(store.save(sessionA, snap2, payload2), true);
  utimesSync(join(root, sessionA.toLowerCase(), `${snap2.toLowerCase()}.jpg`), 2000, 2000);

  const read1 = store.read(sessionA, snap1);
  assert.ok(read1);
  assert.equal(read1.mime, 'image/jpeg');
  assert.deepEqual(Buffer.from(read1.bytes), payload1);

  // Third 90-byte write exceeds 200-byte limit and must evict the oldest file (snap1) while keeping snap2 & snap3.
  assert.equal(store.save(sessionB, snap3, payload3), true);
  assert.equal(store.read(sessionA, snap1), null);
  assert.ok(store.read(sessionA, snap2));
  assert.ok(store.read(sessionB, snap3));

  // deleteSession cleans up that session's screenshots only.
  store.deleteSession(sessionA);
  assert.equal(store.read(sessionA, snap2), null);
  assert.ok(store.read(sessionB, snap3));
});
