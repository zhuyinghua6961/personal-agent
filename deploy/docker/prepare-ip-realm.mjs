import { writeFileSync } from 'node:fs';

const { PUBLIC_USER_HOST: host, OIDC_USER_CLIENT_ID: userClient, OIDC_ADMIN_CLIENT_ID: adminClient,
  OIDC_USER_AUDIENCE: userAudience, OIDC_ADMIN_AUDIENCE: adminAudience,
  BOOTSTRAP_OWNER_SUB: ownerId, IP_ADMIN_PASSWORD: password } = process.env;
if (![host, userClient, adminClient, userAudience, adminAudience, ownerId, password].every(Boolean)) {
  throw new Error('Missing IP deployment identity settings.');
}

const client = (clientId, audience, origin) => ({
  clientId,
  publicClient: true,
  protocol: 'openid-connect',
  standardFlowEnabled: true,
  directAccessGrantsEnabled: false,
  redirectUris: [origin + '/auth/callback', origin + '/'],
  webOrigins: [origin],
  attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': origin + '/' },
  protocolMappers: [{
    name: 'api-audience',
    protocol: 'openid-connect',
    protocolMapper: 'oidc-audience-mapper',
    config: {
      'included.custom.audience': audience,
      'access.token.claim': 'true',
      'id.token.claim': 'false',
    },
  }],
});

const realm = {
  realm: 'personal-agent',
  enabled: true,
  sslRequired: 'all',
  bruteForceProtected: true,
  registrationAllowed: false,
  clients: [
    client(userClient, userAudience, 'https://' + host),
    client(adminClient, adminAudience, 'https://' + host + ':8444'),
  ],
  users: [{
    id: ownerId,
    username: 'admin',
    firstName: 'Personal',
    lastName: 'Agent',
    email: 'admin@personal-agent.invalid',
    emailVerified: true,
    enabled: true,
    credentials: [{ type: 'password', value: password, temporary: false }],
  }],
};

writeFileSync(new URL('./config/realm.json', import.meta.url), JSON.stringify(realm) + '\n', { flag: 'wx', mode: 0o640 });
