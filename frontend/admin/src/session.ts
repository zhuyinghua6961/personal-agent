import { UserManager, WebStorageStateStore } from 'oidc-client-ts';

export const callbackPath = '/auth/callback';
const {
  VITE_OIDC_AUTHORITY: authority,
  VITE_OIDC_CLIENT_ID: client_id,
  VITE_OIDC_AUDIENCE: audience,
  VITE_OIDC_AUDIENCE_PARAMETER: audienceParameter = 'audience',
  VITE_OIDC_SCOPE: scope = 'openid profile email',
} = import.meta.env;

export const manager = authority && client_id && audience ? new UserManager({
  authority,
  client_id,
  redirect_uri: location.origin + callbackPath,
  post_logout_redirect_uri: location.origin,
  response_type: 'code',
  scope,
  extraQueryParams: { [audienceParameter]: audience },
  userStore: new WebStorageStateStore({ store: sessionStorage }),
  stateStore: new WebStorageStateStore({ store: sessionStorage }),
  automaticSilentRenew: false,
  loadUserInfo: false,
}) : null;
