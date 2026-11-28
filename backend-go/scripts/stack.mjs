import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { until } from '../../deploy/local/support.mjs';
import { accessToken } from './oidc.mjs';
import { goRoot, localConfig, pgBin, root, workspace } from './local-config.mjs';

const [command, profile = 'go'] = process.argv.slice(2);
const target = localConfig(profile);
const { state, ports, origins, clients } = target;
// A relative socket path also works for workspaces whose absolute paths exceed sun_path.
process.chdir(goRoot);
const socket = '.local/' + profile + '/control.sock';
const log = join(state, 'stack.log');
const script = fileURLToPath(import.meta.url);
const node = process.execPath;

function control(message) {
  return new Promise((resolveResult, reject) => {
    const connection = createConnection(socket, () => connection.end(message));
    connection.setTimeout(1000, () => connection.destroy(new Error('Local stack control timed out')));
    connection.setEncoding('utf8');
    let response = '';
    connection.on('data', chunk => { response += chunk; });
    connection.on('end', () => resolveResult(response));
    connection.on('error', error => {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) resolveResult('stopped');
      else reject(error);
    });
  });
}

function run(bin, args, options = {}) {
  return new Promise((done, reject) => {
    const child = spawn(bin, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) done();
      else reject(new Error(`${bin} ${args[0]} exited with ${code ?? signal}`));
    });
  });
}

async function health(url, shutdown, token) {
  return until(url, async () => {
    const res = await fetch(url, {
      signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(3000)]),
      headers: token && { Authorization: 'Bearer ' + token },
    });
    if (!res.ok) {
      const data = await res.text();
      throw new Error(`HTTP ${res.status} ${data.slice(0, 300)}`);
    }
    await res.body?.cancel();
    return true;
  }, { signal: shutdown.signal, timeout: 25000 });
}

async function supervise() {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let status = 'starting';
  const controller = createServer({ allowHalfOpen: true }, connection => {
    connection.setTimeout(1000, () => connection.destroy());
    connection.on('error', () => connection.destroy());
    connection.once('data', data => {
      if (data.toString() === 'stop') {
        status = 'stopping';
        stop();
      }
      connection.end(status);
    });
  });
  await new Promise((done, reject) => {
    controller.once('error', reject);
    controller.listen(socket, done);
  });

  let started = false;
  let pgCtl;
  const children = [];
  const data = join(state, 'postgres');
  const yaml = join(state, 'providers.yaml');
  const runtimeToken = randomUUID(), readToken = randomUUID(), bridgeToken = randomUUID();
  const env = {
    ...process.env, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(ports.backend),
    DATABASE_URL: target.dsn, BOOTSTRAP_OWNER_SUB: target.owner,
    OIDC_ISSUER: origins.identity, OIDC_JWKS_URL: origins.identity + '/.well-known/jwks.json',
    OIDC_ADMIN_CLIENT_ID: clients.admin.id, OIDC_ADMIN_AUDIENCE: clients.admin.audience, OIDC_ADMIN_CLIENT_CLAIM: 'client_id',
    OIDC_USER_AUDIENCE: clients.user.audience, LOCAL_ADMIN_ORIGIN: origins.admin, LOCAL_USER_ORIGIN: origins.user,
    LOCAL_USER_CLIENT_ID: clients.user.id, LOCAL_MOCK_PORT: String(ports.mock), LOCAL_MODEL_KEY: 'local-mock-key',
    INVITATION_BRIDGE_URL: origins.identity + '/bridge', INVITATION_BRIDGE_TOKEN: bridgeToken,
    LLM_RUNTIME_URL: origins.runtime, RUNTIME_SERVICE_TOKEN: runtimeToken, LLM_RUNTIME_TIMEOUT_MS: '130000',
    RUNTIME_HOST: '127.0.0.1', RUNTIME_PORT: String(ports.runtime), RUNTIME_CONFIG_PATH: undefined,
    RUNTIME_UPSTREAM_TIMEOUT_MS: '120000', RUNTIME_PRIVATE_PROVIDER_ORIGINS: origins.mock,
    MODEL_CONFIG_BACKEND_URL: origins.backend, MODEL_CONFIG_READ_TOKEN: readToken,
    MODEL_CONFIG_BOOTSTRAP_ACTOR_ID: target.owner, MODEL_CONFIG_YAML_PATH: yaml,
    MODEL_CONFIG_DEV_SECRET_DIR: join(state, 'secrets'), MODEL_CONFIG_SECRET_COMMAND: undefined, MODEL_CONFIG_SECRET_MODULE: undefined,
  };
  const bin = name => join(state, 'bin', name);
  const service = (name, executable, args, cwd, extra = {}) => {
    shutdown.signal.throwIfAborted();
    console.log('Starting ' + name);
    const child = spawn(executable, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const [stream, destination] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.on('data', chunk => {
        output = (output + chunk).slice(-4096);
        destination.write(chunk);
      });
    }
    const exited = new Promise(done => {
      child.once('error', error => done(error.message));
      child.once('exit', (code, signal) => done(code ?? signal));
    });
    void exited.then(reason => {
      if (!shutdown.signal.aborted) shutdown.abort(new Error(`${name} stopped unexpectedly (${reason})`));
    });
    children.push({ child, exited });
    return () => output;
  };

  try {
    const pg = pgBin();
    pgCtl = join(pg, 'pg_ctl');
    if (!existsSync(join(data, 'PG_VERSION'))) {
      await run(join(pg, 'initdb'), ['-D', data, '-U', 'personal_agent', '--auth=trust', '--encoding=UTF8', '--locale=C']);
    }
    shutdown.signal.throwIfAborted();
    await run(pgCtl, ['-D', data, '-l', join(state, 'postgres.log'), '-o',
      `-h 127.0.0.1 -p ${ports.pg} -c unix_socket_directories=''`, '-w', 'start']);
    started = true;
    if (target.go) {
      await mkdir(join(state, 'bin'), { recursive: true });
      await run('go', ['build', '-o', join(state, 'bin') + '/', './cmd/...'], { cwd: goRoot });
    }
    for (const action of ['migrate', 'bootstrap-owner']) {
      shutdown.signal.throwIfAborted();
      if (target.go) await run(bin('db'), [action], { env });
      else await run(node, ['--import', 'tsx', 'src/cli.ts', action], { cwd: workspace('backend'), env });
    }
    if (target.go) {
      await run(join(pg, 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-c',
        "INSERT INTO accounts (id, email, role) VALUES ('local-operator', 'operator@example.test', 'operator') ON CONFLICT (id) DO NOTHING"]);
    }
    const template = await readFile(resolve(root, 'deploy/local/providers.yaml'), 'utf8');
    await writeFile(yaml, template.replaceAll('http://127.0.0.1:4010', origins.mock));
    await writeFile(join(state, 'service-tokens.json'), JSON.stringify({ runtimeToken, readToken, bridgeToken }), { mode: 0o600 });
    service('OIDC and invitation bridge', node, ['--import', 'tsx', 'src/features/admin-accounts/dev-identity.ts'], workspace('backend'));
    service('mock provider', node, ['--import', 'tsx', 'scripts/dev-mock-provider.ts'], workspace('backend'));
    await Promise.all([health(origins.identity + '/.well-known/openid-configuration', shutdown), health(origins.mock + '/healthz', shutdown)]);
    service('TypeScript Runtime', node, ['--import', 'tsx', 'src/index.ts'], workspace('agent-runtime'));
    await health(origins.runtime + '/internal/v1/models', shutdown, runtimeToken);
    if (target.go) service('Go API', bin('api'), [], goRoot);
    else service('TS API', node, ['--import', 'tsx', 'src/server.ts'], workspace('backend'));
    await health(origins.backend + '/healthz', shutdown);
    await health(origins.backend + '/v1/models', shutdown, await accessToken(target, 'user', 'owner'));
    const conversation = target.go
      ? service('Go conversation worker', bin('conversation-worker'), [], goRoot)
      : service('TS conversation worker', node, ['--import', 'tsx', 'src/features/conversations/worker-main.ts'], workspace('backend'));
    const invitation = target.go
      ? service('Go invitation worker', bin('invitation-worker'), [], goRoot)
      : service('TS invitation worker', node, ['--import', 'tsx', 'src/features/admin-accounts/worker.ts'], workspace('backend'));
    await until('both workers', () => conversation().includes('Conversation worker started') &&
      invitation().includes('Invitation worker started'), { signal: shutdown.signal });
    for (const group of ['admin', 'user']) {
      const frontend = target.go && group === 'admin' ? 'admin-vue' : group;
      service(group + ' UI', node, [join(goRoot, 'scripts/vite.mjs'), String(ports[group]), join(state, 'vite-' + group)], workspace('frontend/' + frontend), {
        VITE_OIDC_AUTHORITY: origins.identity, VITE_OIDC_CLIENT_ID: clients[group].id, VITE_OIDC_AUDIENCE: clients[group].audience,
        VITE_OIDC_AUDIENCE_PARAMETER: 'audience', VITE_OIDC_SCOPE: 'openid profile email',
        ADMIN_BACKEND_URL: origins.backend, USER_BACKEND_URL: origins.backend,
        ...(target.go ? { VITE_UNIFIED_ADMIN_ORIGIN: origins.admin, VITE_UNIFIED_USER_ORIGIN: origins.user } : {}),
      });
    }
    await Promise.all([health(origins.admin, shutdown), health(origins.user, shutdown)]);
    console.log(`Ready. API ${origins.backend}  Admin ${origins.admin}  User ${origins.user}`);
    status = 'ready';
    if (!shutdown.signal.aborted) await new Promise(done => shutdown.signal.addEventListener('abort', done, { once: true }));
  } catch (error) {
    if (!shutdown.signal.aborted) shutdown.abort(error);
  } finally {
    status = 'stopping';
    for (const { child } of children) child.kill('SIGTERM');
    const exited = Promise.all(children.map(child => child.exited));
    if (!await Promise.race([exited.then(() => true), delay(15000, false, { ref: false })])) {
      for (const { child } of children) child.kill('SIGKILL');
      await exited;
    }
    try {
      if (started) await run(pgCtl, ['-D', data, '-w', 'stop', '-m', 'fast']);
    } finally {
      await new Promise(done => controller.close(done));
    }
  }
  if (shutdown.signal.reason instanceof Error && shutdown.signal.reason.name !== 'AbortError') throw shutdown.signal.reason;
}

async function main() {
  if (command === 'up') return supervise();
  if (command === 'status') {
    const status = await control('status');
    console.log(status);
    if (status !== 'ready') process.exitCode = 1;
    return;
  }
  if (command === 'stop') {
    if (await control('stop') !== 'stopped') {
      await until('local stack shutdown', async () => await control('status') === 'stopped', { timeout: 25000 });
    }
    console.log(`${profile} stopped.`);
    return;
  }
  if (command !== 'start') throw new Error('Usage: node backend-go/scripts/stack.mjs start | status | stop [go | go-test | ts-test]');
  for (const dir of ['backend', 'agent-runtime', 'frontend/admin', 'frontend/user']) {
    if (!existsSync(resolve(workspace(dir), 'node_modules'))) throw new Error('Run sh backend-go/scripts/install-local.sh first.');
  }
  await mkdir(state, { recursive: true, mode: 0o700 });
  if (await control('status') === 'stopped') {
    if (existsSync(socket)) throw new Error(`Stale control socket in ${state}. Verify the supervisor has exited, then remove control.sock.`);
    const fd = openSync(log, 'a', 0o600);
    const child = spawn(node, [script, 'up', profile], { detached: true, stdio: ['ignore', fd, fd] });
    closeSync(fd);
    const wait = new AbortController();
    try {
      await Promise.race([
        until('local stack readiness', async () => await control('status') === 'ready', { timeout: 120000, signal: wait.signal }),
        new Promise((_, reject) => {
          child.once('error', reject);
          child.once('exit', code => reject(new Error(`Stack process exited (${code}). See ${log}`)));
        }),
      ]);
    } finally {
      wait.abort();
      child.unref();
    }
  } else {
    await until('local stack readiness', async () => await control('status') === 'ready', { timeout: 120000 });
  }
  console.log(`API ${origins.backend}  Admin ${origins.admin}  User ${origins.user}\nLogs ${log}`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
