import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const app = fileURLToPath(new URL('../', import.meta.url));
const root = fileURLToPath(new URL('../../../', import.meta.url));
const state = join(app, '.local');
const data = join(state, 'postgres');
const ports = { vue: 5280, backend: 3300, runtime: 3301, identity: 4301, mock: 4310, pg: 55436 };
for (const [name, value] of Object.entries(ports)) {
  const port = Number(process.env['ADMIN_VUE_' + name.toUpperCase() + '_PORT'] ?? value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid ' + name + ' port');
  ports[name] = port;
}
const origins = Object.fromEntries(Object.entries(ports).map(([name, port]) => [name, 'http://127.0.0.1:' + port]));
if (new Set(Object.values(ports)).size !== Object.keys(ports).length) throw new Error('Local ports must be distinct.');
const pgConfig = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
const pgBin = process.env.ADMIN_VUE_PG_BIN || (pgConfig.status === 0 ? pgConfig.stdout.trim() : '');
if (!pgBin) throw new Error('Set ADMIN_VUE_PG_BIN to the PostgreSQL bin directory.');

const providerFile = join(state, 'providers.yaml');
const bridgeToken = randomUUID();
const env = {
  ...process.env,
  NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(ports.backend),
  DATABASE_URL: 'postgresql://personal_agent@127.0.0.1:' + ports.pg + '/postgres',
  BOOTSTRAP_OWNER_SUB: 'local-owner',
  OIDC_ISSUER: origins.identity, OIDC_JWKS_URL: origins.identity + '/.well-known/jwks.json',
  OIDC_USER_AUDIENCE: 'personal-agent-user-api', OIDC_ADMIN_AUDIENCE: 'personal-agent-admin-api',
  OIDC_ADMIN_CLIENT_ID: 'personal-agent-admin-web', OIDC_ADMIN_CLIENT_CLAIM: 'client_id',
  LOCAL_ADMIN_ORIGIN: origins.vue, LOCAL_USER_ORIGIN: 'http://127.0.0.1:' + (ports.vue === 5281 ? 5280 : 5281),
  LOCAL_USER_CLIENT_ID: 'personal-agent-user-web',
  INVITATION_BRIDGE_URL: origins.identity + '/bridge', INVITATION_BRIDGE_TOKEN: bridgeToken,
  LOCAL_MOCK_PORT: String(ports.mock), LOCAL_MODEL_KEY: 'local-mock-key',
  LLM_RUNTIME_URL: origins.runtime, RUNTIME_SERVICE_TOKEN: randomUUID(),
  RUNTIME_HOST: '127.0.0.1', RUNTIME_PORT: String(ports.runtime),
  RUNTIME_PRIVATE_PROVIDER_ORIGINS: origins.mock, MODEL_CONFIG_BACKEND_URL: origins.backend,
  MODEL_CONFIG_READ_TOKEN: randomUUID(), MODEL_CONFIG_BOOTSTRAP_ACTOR_ID: 'local-owner',
  MODEL_CONFIG_YAML_PATH: providerFile, MODEL_CONFIG_DEV_SECRET_DIR: join(state, 'secrets'),
  VITE_OIDC_AUTHORITY: origins.identity, VITE_OIDC_CLIENT_ID: 'personal-agent-admin-web',
  VITE_OIDC_AUDIENCE: 'personal-agent-admin-api', VITE_OIDC_AUDIENCE_PARAMETER: 'audience',
  VITE_OIDC_SCOPE: 'openid profile email', ADMIN_VUE_PORT: String(ports.vue), ADMIN_BACKEND_URL: origins.backend,
};
delete env.RUNTIME_CONFIG_PATH;
delete env.MODEL_CONFIG_SECRET_MODULE;

const shutdown = new AbortController();
const services = [];
for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => shutdown.abort());
let postgresStarted = false;

function start(command, args, cwd) {
  const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
  const exit = new Promise((resolve) => {
    child.once('error', (error) => resolve(error.message));
    child.once('exit', (code, signal) => resolve(code ?? signal));
  });
  return { child, exit };
}

async function run(command, args, cwd = root) {
  const result = await start(command, args, cwd).exit;
  if (result !== 0) throw new Error(command + ' ' + args[0] + ' exited with ' + result);
}

function service(label, workspace, args) {
  shutdown.signal.throwIfAborted();
  const service = start(process.execPath, args, join(root, workspace));
  services.push(service);
  void service.exit.then((code) => shutdown.abort(new Error(label + ' exited with ' + code)));
}

async function ready(url) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    shutdown.signal.throwIfAborted();
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(1500)]);
    const response = await fetch(url, { signal }).catch(() => null);
    await response?.body?.cancel();
    if (response?.ok) return;
    await delay(150, undefined, { signal: shutdown.signal });
  }
  throw new Error('Timed out waiting for ' + url);
}

try {
  for (const workspace of ['backend', 'agent-runtime', 'frontend/admin-vue']) {
    if (!existsSync(join(root, workspace, 'node_modules'))) throw new Error('Run npm ci in ' + workspace + ' first.');
  }
  await Promise.all(Object.entries(ports).map(([name, port]) => new Promise((resolve, reject) => {
    const listener = createServer();
    listener.once('error', (error) => reject(new Error('Local ' + name + ' port ' + port + ' is unavailable (' + error.code + ').')));
    listener.listen(port, '127.0.0.1', () => listener.close(resolve));
  })));
  await mkdir(state, { recursive: true, mode: 0o700 });
  if (!existsSync(join(data, 'PG_VERSION'))) {
    await run(join(pgBin, 'initdb'), ['-D', data, '-U', 'personal_agent', '--auth=trust', '--encoding=UTF8', '--locale=C']);
  }
  shutdown.signal.throwIfAborted();
  await run(join(pgBin, 'pg_ctl'), ['-D', data, '-l', join(state, 'postgres.log'), '-o',
    '-h 127.0.0.1 -p ' + ports.pg + " -c unix_socket_directories=''", '-w', 'start']);
  postgresStarted = true;
  for (const command of ['migrate', 'bootstrap-owner']) {
    shutdown.signal.throwIfAborted();
    await run(process.execPath, ['--import', 'tsx', 'src/cli.ts', command], join(root, 'backend'));
  }
  const template = await readFile(join(root, 'deploy/local/providers.yaml'), 'utf8');
  await writeFile(providerFile, template.replaceAll('http://127.0.0.1:4010', origins.mock));
  await writeFile(join(state, 'bridge-token'), bridgeToken, { mode: 0o600 });
  service('Identity', 'backend', ['--import', 'tsx', 'src/features/admin-accounts/dev-identity.ts']);
  service('Provider', 'backend', ['--import', 'tsx', 'scripts/dev-mock-provider.ts']);
  service('Runtime', 'agent-runtime', ['--import', 'tsx', 'src/index.ts']);
  service('Backend', 'backend', ['--import', 'tsx', 'src/server.ts']);
  await Promise.all([
    ready(origins.identity + '/.well-known/openid-configuration'),
    ready(origins.mock + '/healthz'),
    ready(origins.backend + '/healthz'),
  ]);
  service('Invitation worker', 'backend', ['--import', 'tsx', 'src/features/admin-accounts/worker.ts']);
  service('Vue', 'frontend/admin-vue', ['node_modules/vite/bin/vite.js']);
  await ready(origins.vue);
  console.log('Vue 管理后台已就绪 ' + origins.vue);
  if (!shutdown.signal.aborted) await new Promise((done) => shutdown.signal.addEventListener('abort', done, { once: true }));
  shutdown.signal.throwIfAborted();
} catch (error) {
  const failure = shutdown.signal.reason ?? error;
  if (failure.name !== 'AbortError') {
    console.error(failure.message);
    process.exitCode = 1;
  }
} finally {
  for (const { child } of services) child.kill('SIGTERM');
  const exited = Promise.all(services.map(({ exit }) => exit));
  if (!await Promise.race([exited.then(() => true), delay(3000, false, { ref: false })])) {
    for (const { child } of services) child.kill('SIGKILL');
    await exited;
  }
  if (postgresStarted) await run(join(pgBin, 'pg_ctl'), ['-D', data, '-w', 'stop', '-m', 'fast']);
}
