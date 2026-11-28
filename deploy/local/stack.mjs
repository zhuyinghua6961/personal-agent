import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, closeSync, openSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localAccessToken } from './oidc-client.mjs';
import { databaseUrl, oidc, origins, ports, root, socket, state } from './settings.mjs';
import { until } from './support.mjs';

process.chdir(root);
const script = resolve(root, 'deploy/local/stack.mjs');
const log = join(state, 'stack.log');
const data = join(state, 'postgres');
const command = process.argv[2];

function control(message) {
  return new Promise((resolveResult, reject) => {
    const connection = createConnection(socket, () => connection.end(message));
    connection.setTimeout(1000, () => connection.destroy(new Error('Local stack control timed out')));
    connection.setEncoding('utf8');
    let response = '';
    connection.on('data', (chunk) => { response += chunk; });
    connection.on('end', () => resolveResult(response));
    connection.on('error', (error) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolveResult('stopped');
      else reject(error);
    });
  });
}

async function waitHttp(url, signal, validate = (response) => response.ok) {
  return until(url, async () => {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
    try {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await validate(response);
    } finally {
      if (!response.bodyUsed) await response.body?.cancel();
    }
  }, { signal, timeout: 25_000 });
}

function run(bin, args, options = {}) {
  const child = spawn(bin, args, { stdio: 'inherit', ...options });
  return new Promise((done, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) done();
      else reject(new Error(`${bin} ${args[0]} exited with ${code ?? signal}`));
    });
  });
}

async function supervise() {
  const shutdown = new AbortController();
  const { signal } = shutdown;
  const children = [];
  let status = 'starting';
  let pgCtl;
  let postgresStarted = false;
  const controller = createServer({ allowHalfOpen: true }, (connection) => {
    connection.setTimeout(1000, () => connection.destroy());
    connection.on('error', () => connection.destroy());
    connection.once('data', (chunk) => {
      if (chunk.toString() === 'stop') {
        status = 'stopping';
        shutdown.abort();
      }
      connection.end(status);
    });
  });
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  await new Promise((done, reject) => {
    controller.once('error', reject);
    controller.listen(socket, done);
  });

  const yaml = join(state, 'providers.yaml');
  const runtimeToken = randomUUID();
  const readToken = randomUUID();
  const bridgeToken = randomUUID();
  const env = {
    ...process.env, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(ports.backend),
    DATABASE_URL: databaseUrl, BOOTSTRAP_OWNER_SUB: oidc.owner,
    OIDC_ISSUER: oidc.issuer, OIDC_JWKS_URL: oidc.issuer + '/.well-known/jwks.json',
    OIDC_ADMIN_CLIENT_ID: oidc.admin.clientId, OIDC_ADMIN_AUDIENCE: oidc.admin.audience,
    OIDC_USER_AUDIENCE: oidc.user.audience, OIDC_ADMIN_CLIENT_CLAIM: 'client_id',
    LOCAL_ADMIN_ORIGIN: origins.admin, LOCAL_USER_ORIGIN: origins.user, LOCAL_USER_CLIENT_ID: oidc.user.clientId,
    LOCAL_MOCK_PORT: String(ports.mock), LOCAL_MODEL_KEY: 'local-mock-key',
    INVITATION_BRIDGE_URL: oidc.issuer + '/bridge', INVITATION_BRIDGE_TOKEN: bridgeToken,
    LLM_RUNTIME_URL: origins.runtime, RUNTIME_SERVICE_TOKEN: runtimeToken,
    RUNTIME_HOST: '127.0.0.1', RUNTIME_PORT: String(ports.runtime), RUNTIME_CONFIG_PATH: undefined,
    RUNTIME_PRIVATE_PROVIDER_ORIGINS: origins.mock,
    MODEL_CONFIG_BACKEND_URL: origins.backend, MODEL_CONFIG_READ_TOKEN: readToken,
    MODEL_CONFIG_BOOTSTRAP_ACTOR_ID: oidc.owner, MODEL_CONFIG_YAML_PATH: yaml,
    MODEL_CONFIG_DEV_SECRET_DIR: join(state, 'secrets'), MODEL_CONFIG_SECRET_MODULE: undefined,
  };

  function service(label, workspace, args, extra = {}) {
    signal.throwIfAborted();
    console.log(`Starting ${label}`);
    const child = spawn(process.execPath, args, {
      cwd: resolve(root, workspace), env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const serviceState = { output: '' };
    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      serviceState.output = (serviceState.output + chunk).slice(-4096);
    });
    child.stderr.pipe(process.stderr, { end: false });
    const exited = new Promise((done) => {
      child.once('error', (error) => done(error.message));
      child.once('exit', (code, exitSignal) => done(code ?? exitSignal));
    });
    void exited.then((reason) => {
      if (!signal.aborted) shutdown.abort(new Error(`${label} stopped unexpectedly (${reason})`));
    });
    children.push({ child, exited });
    return serviceState;
  }

  function vite(name, client, port) {
    return service(`${name} UI`, `frontend/${name}`, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port)], {
      VITE_OIDC_AUTHORITY: oidc.issuer, VITE_OIDC_CLIENT_ID: client.clientId, VITE_OIDC_AUDIENCE: client.audience,
      VITE_OIDC_AUDIENCE_PARAMETER: 'audience', VITE_OIDC_SCOPE: 'openid profile email',
      ADMIN_BACKEND_URL: origins.backend, USER_BACKEND_URL: origins.backend,
    });
  }

  try {
    await Promise.all(Object.entries(ports).map(([name, port]) => new Promise((done, reject) => {
      const listener = createServer();
      listener.once('error', (error) => reject(new Error(`Local ${name} port ${port} is unavailable (${error.code}).`)));
      listener.listen(port, '127.0.0.1', () => listener.close(done));
    })));
    const pgConfig = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
    const pgBin = process.env.LOCAL_PG_BIN || (pgConfig.status === 0 ? pgConfig.stdout.trim() : '');
    pgCtl = join(pgBin, 'pg_ctl');
    if (!existsSync(join(data, 'PG_VERSION'))) {
      await run(join(pgBin, 'initdb'), ['-D', data, '-U', 'personal_agent', '--auth=trust', '--encoding=UTF8', '--locale=C']);
    }
    signal.throwIfAborted();
    await run(pgCtl, ['-D', data, '-l', join(state, 'postgres.log'), '-o',
      `-h 127.0.0.1 -p ${ports.pg} -c unix_socket_directories=''`, '-w', 'start']);
    postgresStarted = true;
    signal.throwIfAborted();
    for (const action of ['migrate', 'bootstrap-owner']) {
      await run(process.execPath, ['--import', 'tsx', 'src/cli.ts', action], { cwd: resolve(root, 'backend'), env });
      signal.throwIfAborted();
    }
    const template = await readFile(resolve(root, 'deploy/local/providers.yaml'), 'utf8');
    await writeFile(yaml, template.replaceAll('http://127.0.0.1:4010', origins.mock));
    await writeFile(join(state, 'bridge-token'), bridgeToken, { mode: 0o600 });

    service('OIDC and invitation bridge', 'backend', ['--import', 'tsx', 'src/features/admin-accounts/dev-identity.ts']);
    await waitHttp(oidc.issuer + '/.well-known/openid-configuration', signal);
    service('mock model provider', 'backend', ['--import', 'tsx', 'scripts/dev-mock-provider.ts']);
    await waitHttp(origins.mock + '/healthz', signal);
    service('Runtime', 'agent-runtime', ['--import', 'tsx', 'src/index.ts']);
    await until('Runtime private catalog', async () => {
      const response = await fetch(origins.runtime + '/internal/v1/models', {
        headers: { Authorization: 'Bearer ' + runtimeToken }, signal: AbortSignal.timeout(2000),
      });
      await response.body?.cancel();
      return response.ok;
    }, { signal });
    service('Backend', 'backend', ['--import', 'tsx', 'src/server.ts']);
    await waitHttp(origins.backend + '/healthz', signal);

    // The first real user-catalog request imports YAML and exercises both private service calls.
    const token = await localAccessToken(oidc.user, 'owner');
    const response = await fetch(origins.backend + '/v1/models', {
      headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`Versioned catalog readiness failed: ${response.status} ${await response.text()}`);
    if (!Array.isArray((await response.json()).models)) throw new Error('Invalid versioned model catalog.');

    const conversation = service('conversation worker', 'backend', ['--import', 'tsx', 'src/features/conversations/worker-main.ts']);
    const invitation = service('invitation worker', 'backend', ['--import', 'tsx', 'src/features/admin-accounts/worker.ts']);
    await until('both workers', () => conversation.output.includes('Conversation worker started') &&
      invitation.output.includes('Invitation worker started'), { signal });
    const admin = vite('admin', oidc.admin, ports.admin);
    const user = vite('user', oidc.user, ports.user);
    await until('both Vite listeners', () => admin.output.includes(origins.admin) && user.output.includes(origins.user), { signal });
    await Promise.all([waitHttp(origins.admin, signal), waitHttp(origins.user, signal)]);
    status = 'ready';
    console.log(`Local stack ready. Admin ${origins.admin}  User ${origins.user}`);
    if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done, { once: true }));
  } catch (error) {
    if (!signal.aborted) shutdown.abort(error);
  } finally {
    status = 'stopping';
    for (const { child } of children) child.kill('SIGTERM');
    const allExited = Promise.all(children.map(({ exited }) => exited));
    if (!await Promise.race([allExited.then(() => true), delay(3000, false, { ref: false })])) {
      for (const { child } of children) child.kill('SIGKILL');
      await allExited;
    }
    try {
      if (postgresStarted) await run(pgCtl, ['-D', data, '-w', 'stop', '-m', 'fast']);
    } finally {
      controller.close();
    }
  }
  if (signal.reason instanceof Error && signal.reason.name !== 'AbortError') throw signal.reason;
}

async function main() {
  if (command === 'up') return supervise();
  if (command === 'status') {
    const status = await control('status');
    console.log(status);
    if (status !== 'ready') process.exitCode = 1;
  } else if (command === 'stop') {
    if (await control('stop') !== 'stopped') {
      await until('local stack shutdown', async () => await control('status') === 'stopped');
    }
    console.log('Local stack stopped.');
  } else if (command === 'start') {
    for (const dir of ['backend', 'agent-runtime', 'frontend/admin', 'frontend/user']) {
      if (!existsSync(resolve(root, dir, 'node_modules'))) throw new Error('Run npm run local:install first.');
    }
    await mkdir(state, { recursive: true, mode: 0o700 });
    if (await control('status') === 'stopped') {
      if (existsSync(socket)) throw new Error(`Stale control socket. After checking the old stack exited, remove ${resolve(socket)}.`);
      const fd = openSync(log, 'a', 0o600);
      const child = spawn(process.execPath, [script, 'up'], { detached: true, stdio: ['ignore', fd, fd] });
      closeSync(fd);
      const wait = new AbortController();
      try {
        await Promise.race([
          until('local stack readiness', async () => await control('status') === 'ready', { timeout: 90_000, signal: wait.signal }),
          new Promise((_, reject) => {
            child.once('error', reject);
            child.once('exit', (code) => reject(new Error(`Stack process exited (${code}). See ${log}`)));
          }),
        ]);
      } finally {
        wait.abort();
        child.unref();
      }
    } else {
      await until('local stack readiness', async () => await control('status') === 'ready', { timeout: 90_000 });
    }
    console.log(`Admin ${origins.admin}  User ${origins.user}  Logs ${log}`);
  } else {
    throw new Error('Usage: node deploy/local/stack.mjs start | status | stop');
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
