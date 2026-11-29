import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const goRoot = resolve(root, 'backend-go');
const offsets = { go: 11300, 'go-test': 7300, 'ts-test': 3300, keycloak: 13300, 'auth-test': 9300, preview: 18700 };
const pgPorts = { go: 56732, 'go-test': 57732, 'ts-test': 58732, keycloak: 59732, 'auth-test': 60732, preview: 61732 };
const defaults = { backend: 3000, runtime: 3001, identity: 4001, mock: 4010, admin: 5180, user: 5181 };
const allPorts = Object.entries(offsets).flatMap(([profile, offset]) => [
  pgPorts[profile], ...Object.values(defaults).map(port => port + offset),
]);
if (new Set(allPorts).size !== allPorts.length) throw new Error('Local stack ports must be distinct.');

export function localConfig(profile) {
  if (!Object.hasOwn(offsets, profile)) throw new Error('Use profile go, go-test, ts-test, keycloak, auth-test or preview.');
  const shift = profile === 'auth-test' ? Number(process.env.LOCAL_AUTH_TEST_PORT_SHIFT ?? 0) : 0;
  if (!Number.isInteger(shift) || shift < 0 || shift > 4000) throw new Error('Invalid LOCAL_AUTH_TEST_PORT_SHIFT.');
  const ports = Object.fromEntries(Object.entries(defaults).map(([name, base]) => [name, base + offsets[profile] + shift]));
  ports.pg = pgPorts[profile] + shift;
  const go = profile !== 'ts-test';
  if (go) {
    ports.redis = ports.pg + 1;
    ports.minio = ports.pg + 2;
    ports.minioConsole = ports.pg + 3;
  }
  if (profile === 'keycloak') {
    ports.mail = 18025;
    ports.smtp = 11025;
  }
  if (profile === 'auth-test') {
    ports.mail = 19025 + shift;
    ports.smtp = 12025 + shift;
  }
  const origins = Object.fromEntries(Object.entries(ports).map(([name, port]) => [name, 'http://127.0.0.1:' + port]));
  if (go) {
    origins.user = 'https://127.0.0.1:' + ports.user;
    origins.admin = origins.user;
  }
  const clients = Object.fromEntries(['admin', 'user'].map(group => [group, {
    id: 'personal-agent-' + group + '-web', audience: 'personal-agent-' + group + '-api', origin: origins[group],
  }]));
  return {
    profile, ports, origins, clients, state: resolve(goRoot, '.local', shift ? profile + '-' + shift : profile), go,
    dsn: 'postgresql://personal_agent@127.0.0.1:' + ports.pg + '/postgres',
    owner: 'local-owner',
  };
}

export const localPassword = 'Personal-agent-local-42!';

export function pgBin() {
  if (process.env.LOCAL_PG_BIN) return process.env.LOCAL_PG_BIN;
  const result = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('Install PostgreSQL or set LOCAL_PG_BIN.');
  return result.stdout.trim();
}

export function workspace(name) {
  const source = resolve(root, name);
  const marker = name.startsWith('frontend/') ? 'vite/dist/node/index.js' : 'tsx/package.json';
  return existsSync(resolve(source, 'node_modules', marker)) ? source : resolve(goRoot, '.local/deps', name);
}
