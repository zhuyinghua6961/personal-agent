import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { until } from '../../deploy/local/support.mjs';

export const realm = 'personal-agent';
export const issuerFor = (target) => target.origins.identity + '/realms/' + realm;
export const localKeycloakLogin = 'local-owner';
export const localKeycloakPassword = 'Local-owner-password-8395!';

export async function localKeycloakCredentials(state) {
  const file = join(state, 'keycloak-fixtures.json');
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const random = () => randomBytes(32).toString('base64');
    const value = { admin: random(), clientSecret: random(), bridge: random(), hmac: random() };
    await writeFile(file, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    return value;
  }
}

export async function bootstrapKeycloak(target, credentials, signal) {
  const base = target.origins.identity;
  await until('Keycloak', async () => (await fetch(base + '/realms/master/.well-known/openid-configuration',
    { signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) })).ok, { signal, timeout: 60000 });
  const token = await fetch(base + '/realms/master/protocol/openid-connect/token', {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'password', client_id: 'admin-cli', username: 'local-bootstrap', password: credentials.admin,
    }), signal,
  });
  if (!token.ok) throw new Error('Local Keycloak bootstrap login failed.');
  const { access_token: access } = await token.json();
  const prefix = '/admin/realms/' + realm;
  const flow = 'personal-agent-browser';
  async function admin(path = '', method = 'GET', body, allowed = []) {
    const res = await fetch(base + (path.startsWith('/admin/') ? path : prefix + path), {
      method, signal, headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok && !allowed.includes(res.status)) throw new Error(`Local Keycloak ${method} ${path}: HTTP ${res.status}`);
    return res.status === 200 ? res.json() : undefined;
  }
  const configured = await admin('', 'GET', undefined, [404]);
  if (!configured) {
    const browsers = Object.values(target.clients).map(({ id, audience, origin }) => ({
      clientId: id, protocol: 'openid-connect', publicClient: true, standardFlowEnabled: true,
      directAccessGrantsEnabled: false, redirectUris: [origin + '/auth/callback'],
      webOrigins: [origin], attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': origin + '/' },
      defaultClientScopes: ['profile', 'email', 'web-origins', 'basic'],
      protocolMappers: [{ name: 'api-audience', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
        config: { 'included.custom.audience': audience, 'access.token.claim': 'true', 'id.token.claim': 'false' } }],
    }));
    await admin('/admin/realms', 'POST', {
      realm, enabled: true, sslRequired: 'NONE', loginWithEmailAllowed: true, duplicateEmailsAllowed: false,
      registrationAllowed: false, resetPasswordAllowed: false, passwordPolicy: 'length(12)',
      clients: [...browsers, { clientId: 'personal-agent-accounts', protocol: 'openid-connect',
        secret: credentials.clientSecret, serviceAccountsEnabled: true, standardFlowEnabled: false,
        directAccessGrantsEnabled: false, publicClient: false }],
    });
    const profile = await admin('/users/profile');
    for (const field of profile.attributes) {
      if (['firstName', 'lastName'].includes(field.name)) delete field.required;
    }
    await admin('/users/profile', 'PUT', profile);
    for (const [username, email] of [[localKeycloakLogin, 'owner@example.test'], ['local-operator', 'operator@example.test']]) {
      await admin('/users', 'POST', { username, email, enabled: true, emailVerified: true,
        credentials: [{ type: 'password', value: localKeycloakPassword, temporary: false }] });
    }
    const [client] = await admin('/clients?clientId=personal-agent-accounts');
    const [management] = await admin('/clients?clientId=realm-management');
    const service = await admin(`/clients/${client.id}/service-account-user`);
    const roles = await Promise.all(['manage-users', 'query-users'].map(role => admin(`/clients/${management.id}/roles/${role}`)));
    await admin(`/users/${service.id}/role-mappings/clients/${management.id}`, 'POST', roles);
    await admin('/authentication/flows/browser/copy', 'POST', { newName: flow });
  }
  const forms = encodeURIComponent(flow + ' forms');
  const executionsPath = '/authentication/flows/' + forms + '/executions';
  const executions = await admin(executionsPath);
  const provider = 'personal-agent-email-login';
  let login = executions.find(item => item.providerId === provider && item.level === 0);
  if (!login) {
    const native = executions.find(item => item.providerId === 'auth-username-password-form' && item.level === 0);
    if (native) await admin('/authentication/executions/' + native.id, 'DELETE');
    await admin('/authentication/flows/' + forms + '/executions/execution', 'POST', { provider });
    login = (await admin(executionsPath)).find(item => item.providerId === provider && item.level === 0);
  }
  await admin(executionsPath, 'PUT', { ...login, requirement: 'REQUIRED' });
  for (let index = login.index; index > 0; index--) {
    await admin('/authentication/executions/' + login.id + '/raise-priority', 'POST');
  }
  if (configured?.browserFlow !== flow) await admin('', 'PUT', { browserFlow: flow });
  const [owner] = await admin('/users?exact=true&username=' + localKeycloakLogin);
  const [operator] = await admin('/users?exact=true&username=local-operator');
  return { owner: owner.id, operator: operator.id };
}
