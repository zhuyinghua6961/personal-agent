import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { timeouts } from './timeouts.js';
import type { Usage } from './contracts.js';
import type { CallStatus } from './model-usage.js';

type Route = { modelVersion: string; modelId: string; providerId: string; upstreamModel: string };
type Event = { status: CallStatus; final: boolean } & Pick<Usage, 'inputTokens' | 'outputTokens' | 'cacheHitTokens' | 'cacheWriteTokens'>;

export function openBillingMeter(env: NodeJS.ProcessEnv, backend: URL) {
  const token = env.BILLING_METERING_TOKEN;
  if (!token) return undefined;
  const path = env.BILLING_METERING_SPOOL ?? '';
  if (!isAbsolute(path) || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) || token.length < 32 ||
      token === env.MODEL_CONFIG_READ_TOKEN || token === env.RUNTIME_SERVICE_TOKEN) {
    throw new Error('Configure a separate billing token and an absolute billing spool path.');
  }
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS deliveries " +
    "(id TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload TEXT, created INTEGER NOT NULL, retry_at INTEGER NOT NULL); " +
    "CREATE TABLE IF NOT EXISTS quarantined (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created INTEGER NOT NULL, status INTEGER NOT NULL)");
  const authorization = "Bearer " + token;
  const active = new Set<string>();
  const recovered = new Set(db.prepare('SELECT id FROM deliveries WHERE payload IS NULL').all().map((row) => String(row.id)));
  const capacity = 10_000;
  const backlogWarningAge = 60_000;
  let lastBacklogCheck = 0;
  let reportedBacklog = false;
  let flushing = false;
  const delay = timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS;

  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      const now = Date.now();
      if (now - lastBacklogCheck >= backlogWarningAge) {
        lastBacklogCheck = now;
        const pending = db.prepare("SELECT count(*) AS queued, min(CASE WHEN payload IS NOT NULL THEN created END) AS oldest FROM deliveries").get();
        const queued = Number(pending?.queued ?? 0);
        const age = pending?.oldest == null ? 0 : now - Number(pending.oldest);
        const unhealthy = queued >= capacity || age >= backlogWarningAge;
        if (unhealthy || reportedBacklog) {
          console.error(JSON.stringify({ event: unhealthy ? 'billing_spool_backlog' : 'billing_spool_recovered', queued, oldestPendingMs: age }));
        }
        reportedBacklog = unhealthy;
      }
      const abandoned = db.prepare('SELECT id FROM deliveries WHERE payload IS NULL AND expires<=?').all(now);
      const discard = (id: string) => {
        db.prepare('DELETE FROM deliveries WHERE id=? AND payload IS NULL').run(id);
        recovered.delete(id);
      };
      for (const row of abandoned) if (!active.has(String(row.id))) discard(String(row.id));
      const uncertain = Array.from(recovered).slice(0, 8);
      for (const id of uncertain) recovered.delete(id);
      await Promise.all(uncertain.map(async (id) => {
        const response = await fetch(new URL('/internal/v1/billing/attempts/' + id, backend), {
          headers: { Authorization: authorization }, redirect: 'error', signal: AbortSignal.timeout(delay),
        }).catch(() => undefined);
        if (response?.status === 404) discard(id);
        else if (response?.ok) {
          const info = await response.json() as { state?: string };
          if (info.state === 'charged' || info.state === 'waived') discard(id);
        } else await response?.body?.cancel();
      }));
      db.prepare('DELETE FROM quarantined WHERE created<?').run(now - 30 * 86_400_000);
      const records = db.prepare('SELECT id,payload FROM deliveries WHERE payload IS NOT NULL AND retry_at<=? ORDER BY created LIMIT 8').all(now);
      await Promise.all(records.map(async (row) => {
        const id = String(row.id);
        const payload = String(row.payload);
        db.prepare('UPDATE deliveries SET retry_at=? WHERE id=?').run(Date.now() + delay, id);
        const response = await fetch(new URL('/internal/v1/billing/attempts/' + id + '/usage', backend), {
          method: 'PUT', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          redirect: 'error', signal: AbortSignal.timeout(delay), body: payload,
        }).catch(() => undefined);
        if (!response) return;
        await response.body?.cancel();
        if (response.status === 204) db.prepare('DELETE FROM deliveries WHERE id=?').run(id);
        else if ([400, 404, 409, 422].includes(response.status)) {
          db.exec('BEGIN IMMEDIATE');
          try {
            db.prepare('INSERT OR IGNORE INTO quarantined VALUES(?,?,?,?)').run(id, payload, Date.now(), response.status);
            db.prepare('DELETE FROM deliveries WHERE id=?').run(id);
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
          console.error(JSON.stringify({ event: 'billing_usage_quarantined', attemptId: id, status: response.status }));
        }
      }));
    } finally {
      flushing = false;
    }
  }

  function drain() {
    void flush().catch(() => console.error(JSON.stringify({ event: 'billing_spool_flush_failed' })));
  }
  setInterval(drain, Math.min(delay, 1_000)).unref();
  drain();

  return {
    async start(id: string, route: Route, requestDeadline: number, parent: AbortSignal) {
      const now = Date.now();
      if (!Number.isFinite(requestDeadline) || now >= requestDeadline) throw new Error('Billing authorization expired');
      const inserted = db.prepare('INSERT OR IGNORE INTO deliveries(id,expires,created,retry_at) ' +
        'SELECT ?,?,?,? WHERE (SELECT count(*) FROM deliveries) < ?').run(id, requestDeadline, now, now, capacity);
      if (inserted.changes !== 1) throw new Error('Billing spool cannot accept this attempt');
      active.add(id);
      try {
        const response = await fetch(new URL('/internal/v1/billing/attempts/' + id + '/start', backend), {
          method: 'POST', headers: { Authorization: authorization, 'Content-Type': 'application/json' },
          redirect: 'error', signal: AbortSignal.any([parent, AbortSignal.timeout(delay)]), body: JSON.stringify(route),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('Billing authorization rejected');
        }
        const result = await response.json() as { startBy?: string };
        const startBy = Math.min(Date.parse(result.startBy ?? ''), requestDeadline);
        if (!Number.isFinite(startBy) || Date.now() >= startBy) throw new Error('Billing authorization expired');
        parent.throwIfAborted();
        db.prepare('UPDATE deliveries SET expires=? WHERE id=? AND payload IS NULL').run(startBy, id);
        return (event: Event) => {
          try {
            const terminalAt = Date.now();
            const saved = db.prepare('UPDATE deliveries SET payload=?,created=?,retry_at=? WHERE id=? AND payload IS NULL')
              .run(JSON.stringify(event), terminalAt, terminalAt, id);
            if (saved.changes !== 1) throw new Error('Billing usage could not be saved');
          } finally {
            active.delete(id);
          }
          drain();
        };
      } catch (error) {
        active.delete(id);
        db.prepare('DELETE FROM deliveries WHERE id=? AND payload IS NULL').run(id);
        throw error;
      }
    },
  };
}

export type BillingMeter = NonNullable<ReturnType<typeof openBillingMeter>>;
