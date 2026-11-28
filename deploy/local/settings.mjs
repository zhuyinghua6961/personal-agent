import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
try {
  process.loadEnvFile(resolve(root, 'deploy/local/.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const defaults = { PG: 55432, BACKEND: 3000, RUNTIME: 3001, IDENTITY: 4001, MOCK: 4010, ADMIN: 5184, USER: 5186 };
export const ports = Object.fromEntries(Object.entries(defaults).map(([name, fallback]) => {
  const port = Number(process.env[`LOCAL_${name}_PORT`] ?? fallback);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`Invalid LOCAL_${name}_PORT`);
  return [name.toLowerCase(), port];
}));
if (new Set(Object.values(ports)).size !== Object.keys(ports).length) throw new Error('Local ports must be distinct.');

export const origins = Object.fromEntries(Object.entries(ports).map(([name, port]) => [name, `http://127.0.0.1:${port}`]));
export const oidc = {
  issuer: origins.identity,
  owner: 'local-owner',
  admin: { clientId: 'personal-agent-admin-web', audience: 'personal-agent-admin-api', origin: origins.admin },
  user: { clientId: 'personal-agent-user-web', audience: 'personal-agent-user-api', origin: origins.user },
};
export const databaseUrl = `postgresql://personal_agent@127.0.0.1:${ports.pg}/postgres`;
export const state = resolve(root, '.local-stack');
export const socket = '.local-stack/control.sock';
