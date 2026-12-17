import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { openSync, closeSync, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { basename, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { until } from '../../deploy/local/support.mjs';
import { accessToken } from './oidc.mjs';
import { goRoot, localConfig, localPassword, pgBin, root, workspace } from './local-config.mjs';
import { bootstrapKeycloak, issuerFor, localKeycloakCredentials } from './local-keycloak.mjs';

const [command, profile = 'go'] = process.argv.slice(2);
const target = localConfig(profile);
const { state, ports, origins, clients } = target;
// A relative socket path also works for workspaces whose absolute paths exceed sun_path.
process.chdir(goRoot);
const socket = '.local/' + basename(state) + '/control.sock';
const log = join(state, 'stack.log');
const script = fileURLToPath(import.meta.url);
const node = process.execPath;
const realIdentity = profile === 'keycloak';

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

function run(bin, args, options = {}, input) {
  return new Promise((done, reject) => {
    const child = spawn(bin, args, { stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'], ...options });
    if (input !== undefined) child.stdin.end(input + '\n');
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
  const runtimeToken = randomUUID(), readToken = randomUUID();
  const cert = join(state, 'local-tls.pem'), key = join(state, 'local-tls-key.pem');
  let tableSocketDir;
  let documentSocketDir;
  const env = {
    ...process.env, NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(ports.backend),
    DATABASE_URL: target.dsn, BOOTSTRAP_OWNER_SUB: target.owner,
    OIDC_ISSUER: origins.identity, OIDC_JWKS_URL: origins.identity + '/.well-known/jwks.json',
    OIDC_ADMIN_CLIENT_ID: clients.admin.id, OIDC_ADMIN_AUDIENCE: clients.admin.audience, OIDC_ADMIN_CLIENT_CLAIM: 'client_id',
    OIDC_USER_AUDIENCE: clients.user.audience, LOCAL_ADMIN_ORIGIN: origins.admin, LOCAL_USER_ORIGIN: origins.user,
    LOCAL_USER_CLIENT_ID: clients.user.id, LOCAL_MOCK_PORT: String(ports.mock), LOCAL_MODEL_KEY: 'local-mock-key',
    LLM_RUNTIME_URL: origins.runtime, RUNTIME_SERVICE_TOKEN: runtimeToken,
    RUNTIME_HOST: '127.0.0.1', RUNTIME_PORT: String(ports.runtime), RUNTIME_CONFIG_PATH: undefined,
    RUNTIME_PRIVATE_PROVIDER_ORIGINS: origins.mock,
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
    if (target.go) {
      if (!existsSync(cert) || !existsSync(key)) {
        await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
          '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert]);
      }
      setDefaultCACertificates([...getCACertificates('default'), await readFile(cert, 'utf8')]);
      const imKeyPath = join(state, 'im-credential-key');
      if (!existsSync(imKeyPath)) {
        await writeFile(imKeyPath, randomBytes(32).toString('base64'), { mode: 0o600 });
      }
      Object.assign(env, {
        IM_CREDENTIAL_KEY: process.env.IM_CREDENTIAL_KEY || await readFile(imKeyPath, 'utf8'),
        ...(process.env.BILLING_METERING_TOKEN && {
          BILLING_METERING_SPOOL: process.env.BILLING_METERING_SPOOL || join(state, 'billing-usage.sqlite'),
        }),
        REDIS_URL: 'redis://127.0.0.1:' + ports.redis,
        PUBLIC_USER_ORIGIN: origins.user,
        ACCOUNT_SELF_SERVICE: 'true', ACCOUNT_CODE_HMAC_KEY: randomBytes(32).toString('base64'),
        ACCOUNT_TRUST_PROXY: 'true',
      });
      service('Redis', process.env.LOCAL_REDIS_BIN || 'redis-server', ['--bind', '127.0.0.1', '--port', String(ports.redis),
        '--save', '', '--appendonly', 'no'], state);
      if (process.env.LOCAL_MINIO_BIN && !env.OBJECT_STORAGE_URL) {
        const objectData = join(state, 'minio');
        const credentialsPath = join(state, 'minio-credentials.json');
        await mkdir(objectData, { recursive: true, mode: 0o700 });
        if (!existsSync(credentialsPath)) {
          await writeFile(credentialsPath, JSON.stringify({
            MINIO_ROOT_USER: 'local-storage-admin',
            MINIO_ROOT_PASSWORD: randomBytes(24).toString('hex'),
            OBJECT_STORAGE_ACCESS_KEY: 'local-storage-api',
            OBJECT_STORAGE_SECRET_KEY: randomBytes(24).toString('hex'),
          }), { mode: 0o600 });
        }
        const { MINIO_ROOT_USER, MINIO_ROOT_PASSWORD, ...appCredentials } = JSON.parse(await readFile(credentialsPath, 'utf8'));
        Object.assign(env, appCredentials, {
          OBJECT_STORAGE_URL: origins.minio, OBJECT_STORAGE_BUCKET: 'personal-agent',
        });
        const adminCredentials = { MINIO_ROOT_USER, MINIO_ROOT_PASSWORD };
        service('MinIO', process.env.LOCAL_MINIO_BIN, ['server', objectData, '--address', '127.0.0.1:' + ports.minio,
          '--console-address', '127.0.0.1:' + ports.minioConsole], state, adminCredentials);
        await health(origins.minio + '/minio/health/ready', shutdown);
        await run('sh', [join(root, 'deploy/docker/minio-init.sh')], {
          env: { ...env, ...adminCredentials, MINIO_CLIENT: process.env.LOCAL_MC_BIN || 'mc' },
        });
      }
    }
    const pg = pgBin();
    pgCtl = join(pg, 'pg_ctl');
    if (!existsSync(join(data, 'PG_VERSION'))) {
      await run(join(pg, 'initdb'), ['-D', data, '-U', 'personal_agent', '--auth=trust', '--encoding=UTF8', '--locale=C']);
    }
    shutdown.signal.throwIfAborted();
    await run(pgCtl, ['-D', data, '-l', join(state, 'postgres.log'), '-o',
      `-h 127.0.0.1 -p ${ports.pg} -c unix_socket_directories=''`, '-w', 'start']);
    started = true;
    if (profile === 'auth-test') {
      service('Mailpit', process.env.LOCAL_MAILPIT_BIN || 'mailpit',
        ['--listen', '127.0.0.1:' + ports.mail, '--smtp', '127.0.0.1:' + ports.smtp], root);
    }
    if (realIdentity) {
      const home = process.env.LOCAL_KEYCLOAK_HOME;
      const mailpit = process.env.LOCAL_MAILPIT_BIN || 'mailpit';
      if (!home) throw new Error('Set LOCAL_KEYCLOAK_HOME to the extracted Keycloak distribution.');
      const credentials = await localKeycloakCredentials(state);
      Object.assign(env, {
        OIDC_ISSUER: issuerFor(target), OIDC_JWKS_URL: issuerFor(target) + '/protocol/openid-connect/certs',
        OIDC_ADMIN_CLIENT_CLAIM: 'azp', ACCOUNT_SELF_SERVICE: 'true',
        ACCOUNT_KEYCLOAK_CLIENT_ID: 'personal-agent-accounts', ACCOUNT_KEYCLOAK_CLIENT_SECRET: credentials.clientSecret,
        ACCOUNT_KEYCLOAK_BRIDGE_TOKEN: credentials.bridge, ACCOUNT_CODE_HMAC_KEY: credentials.hmac,
      });
      await copyFile(join(root, 'deploy/keycloak/target/personal-agent-keycloak-1.0.0.jar'),
        join(home, 'providers/personal-agent-keycloak.jar'));
      const keycloakDB = execFileSync(join(pg, 'psql'), [target.dsn, '-Atc',
        "SELECT 1 FROM pg_database WHERE datname='keycloak'"], { encoding: 'utf8' }).trim();
      if (!keycloakDB) await run(join(pg, 'createdb'), ['--maintenance-db=' + target.dsn, 'keycloak']);
      service('Mailpit', mailpit, ['--listen', '127.0.0.1:' + ports.mail, '--smtp', '127.0.0.1:' + ports.smtp], root);
      service('Keycloak', join(home, 'bin/kc.sh'), ['start-dev', '--http-host=127.0.0.1', '--http-port=' + ports.identity,
        '--db=postgres', '--db-username=personal_agent', '--db-url=jdbc:postgresql://127.0.0.1:' + ports.pg + '/keycloak',
        '--spi-theme--cache-templates=false', '--spi-theme--cache-themes=false'], root, {
        KC_BOOTSTRAP_ADMIN_USERNAME: 'local-bootstrap', KC_BOOTSTRAP_ADMIN_PASSWORD: credentials.admin,
        PERSONAL_AGENT_USER_ORIGIN: origins.user, PERSONAL_AGENT_ACCOUNT_API: origins.backend,
        PERSONAL_AGENT_ACCOUNT_BRIDGE_TOKEN: credentials.bridge,
      });
      const members = await bootstrapKeycloak(target, credentials, shutdown.signal);
      env.BOOTSTRAP_OWNER_SUB = env.MODEL_CONFIG_BOOTSTRAP_ACTOR_ID = members.owner;
      target.operator = members.operator;
    }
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
        "INSERT INTO accounts (id, email, role) VALUES ('" + (target.operator ?? 'local-operator') +
        "', 'operator@example.test', 'operator') ON CONFLICT (id) DO NOTHING"]);
      if (realIdentity) {
        await run(bin('db'), ['import-keycloak', '--apply'], { env: { ...env,
          KEYCLOAK_COPY_DATABASE_URL: target.dsn.replace(/postgres$/, 'keycloak'), KEYCLOAK_COPY_REALM: 'personal-agent',
        } });
      } else {
        await run(join(pg, 'psql'), [target.dsn, '-v', 'ON_ERROR_STOP=1', '-c',
          "INSERT INTO accounts (id,email,email_verified) VALUES ('local-user','user@example.test',true) ON CONFLICT (id) DO NOTHING"]);
        for (const name of ['owner', 'operator', 'user']) {
          const id = 'local-' + name;
          const configured = execFileSync(join(pg, 'psql'), [target.dsn, '-Atc',
            "SELECT 1 FROM accounts WHERE id='" + id + "' AND login_name IS NOT NULL"], { encoding: 'utf8' }).trim();
          if (!configured) await run(bin('db'), ['set-password', id, name], { env }, localPassword);
        }
      }
    }
    const template = await readFile(resolve(root, 'deploy/local/providers.yaml'), 'utf8');
    await writeFile(yaml, template.replaceAll('http://127.0.0.1:4010', origins.mock));
    await writeFile(join(state, 'service-tokens.json'), JSON.stringify({ runtimeToken, readToken }), { mode: 0o600 });
    if (!target.go) service('development OIDC', node, ['--import', 'tsx', 'src/features/admin-accounts/dev-identity.ts'], workspace('backend'));
    service('mock provider', node, ['--import', 'tsx', 'scripts/dev-mock-provider.ts'], workspace('backend'));
    await health(origins.mock + '/healthz', shutdown);
    if (!target.go) await health(origins.identity + '/.well-known/openid-configuration', shutdown);
    const toolFixture = profile === 'auth-test' ? ['--import', new URL('./builtin-tools-fixture.mjs', import.meta.url).href] : [];
    service('TypeScript Runtime', node, ['--import', 'tsx', ...toolFixture, 'src/index.ts'], workspace('agent-runtime'));
    await health(origins.runtime + '/internal/v1/models', shutdown, runtimeToken);
    if (target.go) {
      const twVenv = resolve(root, 'table-worker/.venv/bin/python');
      if (process.env.LOCAL_TABLE_WORKER === '1' && existsSync(twVenv)) {
        tableSocketDir = await mkdtemp('/tmp/pa-table-');
        const twSocket = join(tableSocketDir, 'worker.sock');
        Object.assign(env, {
          TABLE_TRANSFORM_ENABLED: 'true',
          TABLE_WORKER_SOCKET: twSocket,
        });
        service('Table worker', twVenv, ['-m', 'app.main'], resolve(root, 'table-worker'));
      }
      if (process.env.LOCAL_DOCUMENT_RENDERER === '1') {
        documentSocketDir = await mkdtemp('/tmp/pa-documents-');
        const socket = join(documentSocketDir, 'render.sock');
        Object.assign(env, {
          DOCUMENT_RENDER_SOCKET: socket,
          DOCUMENT_REFERENCE_DOCX: resolve(root, 'deploy/docker/document-renderer/reference.docx'),
        });
        service('Document renderer', bin('document-renderer'), [], goRoot);
      }
      service('Go API', bin('api'), [], goRoot);
      if (profile === 'auth-test' && env.LOCAL_SCHEDULED_EMAIL_REPLICA === '1') {
        const replicaPort = ports.backend + 2;
        service('Go API email replica', bin('api'), [], goRoot, { PORT: String(replicaPort) });
        await health('http://127.0.0.1:' + replicaPort + '/healthz', shutdown);
      }
    } else service('TS API', node, ['--import', 'tsx', 'src/server.ts'], workspace('backend'));
    await health(origins.backend + '/healthz', shutdown);
    if (!target.go) await health(origins.backend + '/v1/models', shutdown, await accessToken(target, 'user', 'owner'));
    if (target.go && env.CONVERSATION_DISPATCH_MODE === 'rabbitmq') service('Go work publisher', bin('work-publisher'), [], goRoot);
    const conversation = target.go
      ? service('Go conversation worker', bin('conversation-worker'), [], goRoot)
      : service('TS conversation worker', node, ['--import', 'tsx', 'src/features/conversations/worker-main.ts'], workspace('backend'));
    await until('conversation worker', () => conversation().includes('Conversation worker started'), { signal: shutdown.signal });
    for (const group of ['admin', 'user']) {
      const frontend = target.go && group === 'admin' ? 'admin-vue' : group;
      service(group + ' UI', node, [join(goRoot, 'scripts/vite.mjs'), String(ports[group]), join(state, 'vite-' + group)], workspace('frontend/' + frontend), {
        VITE_OIDC_AUTHORITY: env.OIDC_ISSUER, VITE_OIDC_CLIENT_ID: clients[group].id, VITE_OIDC_AUDIENCE: clients[group].audience,
        VITE_OIDC_AUDIENCE_PARAMETER: 'audience', VITE_OIDC_SCOPE: 'openid profile email',
        ADMIN_BACKEND_URL: origins.backend, USER_BACKEND_URL: origins.backend,
        VITE_ACCOUNT_SELF_SERVICE: String(target.go),
        ...(target.go ? {
          LOCAL_ADMIN_UI: 'http://127.0.0.1:' + ports.admin,
          ...(group === 'user' ? { LOCAL_TLS_CERT: cert, LOCAL_TLS_KEY: key, LOCAL_TLS_ORIGIN: origins.user } : {}),
        } : {}),
      });
    }
    await Promise.all([health(origins.admin + (target.go ? '/admin/' : '/'), shutdown), health(origins.user, shutdown)]);
    console.log(`Ready. API ${origins.backend}  Admin ${origins.admin}${target.go ? '/admin/' : ''}  User ${origins.user}`);
    status = 'ready';
    if (!shutdown.signal.aborted) await new Promise(done => shutdown.signal.addEventListener('abort', done, { once: true }));
  } catch (error) {
    if (!shutdown.signal.aborted) shutdown.abort(error);
  } finally {
    if (tableSocketDir) await rm(tableSocketDir, { recursive: true, force: true });
    if (documentSocketDir) await rm(documentSocketDir, { recursive: true, force: true });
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
  if (command !== 'start') throw new Error('Usage: node backend-go/scripts/stack.mjs start | status | stop [go | go-test | ts-test | keycloak | auth-test | preview]');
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
  console.log(`API ${origins.backend}  Admin ${origins.admin}${target.go ? '/admin/' : ''}  User ${origins.user}\nLogs ${log}`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
