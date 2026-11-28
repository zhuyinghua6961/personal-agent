import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { until } from '../../deploy/local/support.mjs';
import { accessToken } from './oidc.mjs';
import { localConfig, pgBin, workspace } from './local-config.mjs';

const go = localConfig('go-test');
const ts = localConfig('ts-test');
const pg = pgBin();
const name = 'compat_' + randomBytes(6).toString('hex');
const dsn = new URL(ts.dsn);
dsn.pathname = '/' + name;
const work = await mkdtemp(join(go.state, 'existing-'));
const backup = join(work, 'ts.dump');
const binary = name => join(go.state, 'bin', name);
const run = (command, args, options = {}) => execFileSync(command, args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options,
});
const { runtimeToken, readToken } = JSON.parse(await readFile(join(ts.state, 'service-tokens.json'), 'utf8'));
const env = {
  ...process.env, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(go.ports.backend + 2),
  DATABASE_URL: dsn.href, OIDC_ISSUER: ts.origins.identity, OIDC_JWKS_URL: ts.origins.identity + '/.well-known/jwks.json',
  OIDC_USER_AUDIENCE: ts.clients.user.audience, OIDC_ADMIN_AUDIENCE: ts.clients.admin.audience,
  OIDC_ADMIN_CLIENT_ID: ts.clients.admin.id, OIDC_ADMIN_CLIENT_CLAIM: 'client_id',
  LLM_RUNTIME_URL: ts.origins.runtime, RUNTIME_SERVICE_TOKEN: runtimeToken, MODEL_CONFIG_READ_TOKEN: readToken,
  MODEL_CONFIG_DEV_SECRET_DIR: join(ts.state, 'secrets'), MODEL_CONFIG_YAML_PATH: '',
  MODEL_CONFIG_SECRET_MODULE: '', MODEL_CONFIG_SECRET_COMMAND: '',
};
const apiOrigin = 'http://' + env.HOST + ':' + env.PORT;
let created = false;
let api;
let apiExit;

async function json(origin, token, path) {
  const response = await fetch(origin + path, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) });
  const body = await response.json();
  assert.equal(response.status, 200, `${path} returned ${JSON.stringify(body)}`);
  return body;
}

try {
  run(join(pg, 'createdb'), ['--maintenance-db=' + ts.dsn, name]);
  created = true;
  run(join(pg, 'pg_dump'), ['--format=custom', '--file=' + backup, ts.dsn]);
  run(join(pg, 'pg_restore'), ['--exit-on-error', '--dbname=' + dsn.href, backup]);
  const migrate = run(binary('db'), ['migrate'], { env });
  assert.match(migrate, /No pending migrations/);
  const reverse = run(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'migrate'], {
    cwd: workspace('backend'), env: { ...process.env, DATABASE_URL: go.dsn },
  });
  assert.match(reverse, /No pending migrations/);
  api = spawn(binary('api'), [], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  apiExit = once(api, 'exit');
  await Promise.race([
    until('Go API on the restored database', async () => {
      const res = await fetch(apiOrigin + '/healthz', { signal: AbortSignal.timeout(1000) });
      await res.body?.cancel();
      return res.ok;
    }),
    apiExit.then(([code, signal]) => { throw new Error(`Go compatibility API exited (${code ?? signal})`); }),
  ]);
  const [admin, user] = await Promise.all([accessToken(ts, 'admin', 'owner'), accessToken(ts, 'user', 'user')]);
  const source = (token, path) => json(ts.origins.backend, token, path);
  async function compare(token, path) {
    const expected = await source(token, path);
    assert.deepEqual(await json(apiOrigin, token, path), expected, path);
    return expected;
  }
  const accounts = await compare(admin, '/v1/admin/accounts?limit=1');
  await compare(admin, '/v1/admin/accounts?limit=1&cursor=' + accounts.nextCursor);
  const audit = await compare(admin, '/v1/admin/audit-events?limit=1');
  await compare(admin, '/v1/admin/audit-events?limit=1&cursor=' + audit.nextCursor);
  const invite = await source(admin, '/v1/admin/audit-events?action=account.invite&limit=1');
  assert(invite.items.length > 0);
  await compare(admin, '/v1/admin/account-invitations/' + invite.items[0].targetId);
  const config = await compare(admin, '/v1/admin/model-config');
  await compare(readToken, '/internal/v1/model-config/versions/' + config.activeVersionId);
  await compare(user, '/v1/models');
  await compare(admin, '/v1/admin/announcements');
  const list = await compare(user, '/v1/conversations');
  assert(list.conversations.length > 0);
  const detail = await compare(user, '/v1/conversations/' + list.conversations[0].id);
  assert.equal(detail.messages.at(-1).status, 'completed');
  console.log('Restored TS data: matched accounts, audit and cursors, invitations, model versions, announcements and conversation snapshots.');
  console.log('Go migration on TS schema and TS migration on Go schema both reported no pending migrations.');
} finally {
  if (api) {
    api.kill('SIGTERM');
    await apiExit;
  }
  if (created) run(join(pg, 'dropdb'), ['--maintenance-db=' + ts.dsn, name]);
  await rm(work, { recursive: true, force: true });
}
