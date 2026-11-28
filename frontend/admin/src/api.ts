export type AdminRole = 'owner' | 'operator';
export interface AdminAccount { id: string; email: string | null; role: AdminRole }
export type AdminApi = <T>(path: string, options?: RequestInit) => Promise<T>;
export interface AdminPageProps { account: AdminAccount; api: AdminApi }
export interface Page<T> { items: T[]; nextCursor: string | null }

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly requestId?: string) {
    super(message);
  }
}

export function createAdminApi(accessToken: string, onSessionError: (error: ApiError) => void): AdminApi {
  return async (path, options) => {
    if (!path.startsWith('/v1/admin/') || !new URL(path, location.origin).pathname.startsWith('/v1/admin/')) {
      throw new Error('Invalid admin API path');
    }
    const headers = new Headers(options?.headers);
    headers.set('Authorization', `Bearer ${accessToken}`);
    if (options?.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const response = await fetch(path, { ...options, headers, redirect: 'error', cache: 'no-store' });
    const body = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error = new ApiError(response.status, body?.error?.code ?? 'REQUEST_FAILED',
        body?.error?.message ?? '请求失败', body?.error?.requestId ?? response.headers.get('X-Request-Id') ?? undefined);
      if (error.status === 401 || error.code === 'ACCOUNT_SUSPENDED') onSessionError(error);
      throw error;
    }
    return body;
  };
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const labels: Record<string, string> = {
      UNAUTHENTICATED: '登录已过期，请重新登录。',
      FORBIDDEN: '当前账号没有此操作权限。',
      ACCOUNT_SUSPENDED: '当前账号已停用。',
      ACCOUNT_NOT_FOUND: '账号不存在。',
      INVITATION_NOT_FOUND: '邀请不存在。',
      LAST_ACTIVE_OWNER: '至少保留一位启用的所有者。',
      REVISION_CONFLICT: '账号已更新，请确认最新信息后重新保存。',
      INVALID_STATUS_TRANSITION: '账号已经处于所选角色和状态。',
      INVALID_REQUEST: '请求参数有误，请检查后重试。',
    };
    return labels[error.code] ?? error.message;
  }
  return '连接失败，请重试。';
}

export function dateLabel(date: string | null) {
  return date === null ? '—' : new Date(date).toLocaleString('zh-CN', {
    dateStyle: 'medium', timeStyle: 'short', hour12: false,
  });
}
