import { ref, shallowRef } from 'vue';
import { UserManager, WebStorageStateStore, type User } from 'oidc-client-ts';
import { adminRequest, ApiError, errorMessage, type AdminAccount } from './api';

const {
  VITE_OIDC_AUTHORITY: authority,
  VITE_OIDC_CLIENT_ID: client_id,
  VITE_OIDC_AUDIENCE: audience,
  VITE_OIDC_AUDIENCE_PARAMETER: audienceParameter = 'audience',
  VITE_OIDC_SCOPE: scope = 'openid profile email',
} = import.meta.env;
export const callbackPath = '/auth/callback';
const manager = authority && client_id && audience ? new UserManager({
  authority, client_id, scope,
  redirect_uri: location.origin + callbackPath,
  post_logout_redirect_uri: location.origin,
  response_type: 'code',
  extraQueryParams: { [audienceParameter]: audience },
  userStore: new WebStorageStateStore({ store: sessionStorage }),
  stateStore: new WebStorageStateStore({ store: sessionStorage }),
  automaticSilentRenew: false,
  loadUserInfo: false,
}) : null;

export const account = shallowRef<AdminAccount | null>(null);
export const sessionError = ref('');
export const checking = ref(true);
export const redirecting = ref(false);
const user = shallowRef<User | null>(null);

function clearSession(message = '') {
  user.value = null;
  account.value = null;
  sessionError.value = message;
}

function expire() {
  clearSession('登录已过期，请重新登录。');
  void manager?.removeUser();
}
manager?.events.addAccessTokenExpired(expire);

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const current = user.value;
  if (!current || current.expired) {
    if (current?.expired) expire();
    throw new ApiError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录。');
  }
  try {
    return await adminRequest<T>(current.access_token, path, options);
  } catch (error) {
    if (current === user.value && error instanceof ApiError && (error.status === 401 || error.code === 'ACCOUNT_SUSPENDED')) {
      clearSession(errorMessage(error));
      void manager?.removeUser();
    }
    throw error;
  }
}

export async function refreshIdentity() {
  const current = user.value;
  if (!current) return;
  try {
    const identity = await api<AdminAccount>('/v1/admin/me');
    if (current !== user.value) return;
    account.value = identity;
    sessionError.value = '';
  } catch (error) {
    if (current !== user.value) return;
    if (!account.value || error instanceof ApiError && error.status === 403) {
      clearSession(errorMessage(error));
      await manager?.removeUser();
    }
  }
}

export async function initializeSession(): Promise<string | undefined> {
  const isCallback = location.pathname === callbackPath;
  let returnTo = isCallback ? '/accounts' : undefined;
  try {
    if (!manager) {
      sessionError.value = '缺少身份服务配置。';
      return returnTo;
    }
    const current = isCallback ? await manager.signinRedirectCallback() : await manager.getUser();
    if (current?.expired) expire();
    else if (current) {
      user.value = current;
      if (isCallback) returnTo = (current.state as { returnTo?: string } | undefined)?.returnTo ?? returnTo;
      await refreshIdentity();
    }
  } catch {
    sessionError.value = '身份服务登录失败，请重试。';
  } finally {
    checking.value = false;
  }
  return returnTo;
}

export async function login(returnTo: string) {
  if (!manager || redirecting.value) return;
  sessionError.value = '';
  redirecting.value = true;
  try {
    await manager.signinRedirect({ state: { returnTo } });
  } catch {
    sessionError.value = '无法打开身份服务，请重试。';
    redirecting.value = false;
  }
}

export async function logout() {
  if (redirecting.value) return;
  const current = user.value;
  redirecting.value = true;
  clearSession();
  try {
    const endpoint = await manager?.metadataService.getEndSessionEndpoint().catch(() => undefined);
    if (endpoint && current?.id_token) await manager?.signoutRedirect({ id_token_hint: current.id_token });
    else await manager?.removeUser();
  } catch {
    await manager?.removeUser();
  } finally {
    redirecting.value = false;
  }
}

export const identityConfigured = Boolean(manager);
