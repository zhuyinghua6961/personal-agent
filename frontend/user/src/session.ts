import { UserManager, WebStorageStateStore } from 'oidc-client-ts';

export const callbackPath = '/auth/callback';
export const adminOrigin: string | undefined = import.meta.env.VITE_UNIFIED_ADMIN_ORIGIN;
export const logoutMarker = 'personal-agent:user-signout';
const {
  VITE_OIDC_AUTHORITY: authority,
  VITE_OIDC_CLIENT_ID: client_id,
  VITE_OIDC_AUDIENCE: audience,
  VITE_OIDC_AUDIENCE_PARAMETER: parameter = 'audience',
  VITE_OIDC_SCOPE: scope = 'openid profile email',
} = import.meta.env;

export const manager = authority && client_id && audience ? new UserManager({
  authority, client_id, redirect_uri: location.origin + callbackPath, response_type: 'code', scope,
  ...(adminOrigin ? { post_logout_redirect_uri: location.origin + '/' } : {}),
  extraQueryParams: { [parameter]: audience },
  userStore: new WebStorageStateStore({ store: sessionStorage }),
  stateStore: new WebStorageStateStore({ store: sessionStorage }),
  automaticSilentRenew: false,
  loadUserInfo: false,
}) : null;

export function signIn(adminPath: string | null) {
  return manager?.signinRedirect({ state: { adminPath } });
}
