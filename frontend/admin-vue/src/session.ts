import { ref, shallowRef } from 'vue';
import { adminRequest, ApiError, errorMessage, type AdminAccount } from './api';

export const account = shallowRef<AdminAccount | null>(null);
export const sessionError = ref('');
export const checking = ref(true);
export const redirecting = ref(false);

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  try {
    return await adminRequest<T>(path, options);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.code === 'ACCOUNT_SUSPENDED')) {
      expireSession();
      sessionError.value = errorMessage(error);
    }
    throw error;
  }
}

export function expireSession() {
  account.value = null;
  sessionError.value = '登录已过期，请重新登录。';
}

export async function refreshIdentity() {
  try {
    account.value = await adminRequest<AdminAccount>('/v1/admin/me');
    sessionError.value = '';
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) account.value = null;
    if (account.value && error instanceof ApiError && error.status === 401) expireSession();
    throw error;
  }
}

export async function initializeSession() {
  try {
    await refreshIdentity();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      login(location.pathname + location.search);
    } else {
      sessionError.value = errorMessage(error);
    }
  } finally {
    checking.value = false;
  }
}

export function login(returnTo: string) {
  if (redirecting.value) return;
  redirecting.value = true;
  const next = new URL('/', location.origin);
  next.searchParams.set('adminPath', returnTo);
  location.replace(next.href);
}

export function returnAfterPasswordChange() {
  account.value = null;
  location.replace('/?passwordUpdated=1');
}

export async function logout() {
  if (redirecting.value) return;
  redirecting.value = true;
  try {
    const response = await fetch('/v1/session/logout', { method: 'POST' });
    if (!response.ok) throw new Error();
    account.value = null;
    location.replace('/');
  } catch {
    sessionError.value = '退出失败，请重试。';
  } finally {
    redirecting.value = false;
  }
}
