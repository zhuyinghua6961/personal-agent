export interface Page<T> { items: T[]; nextCursor: string | null }
export interface AdminAccount {
  mailAvailable?: boolean;
  selfServiceEnabled?: boolean;
  id: string;
  email: string | null;
  role: 'owner' | 'operator';
  billing?: { wallet: boolean; redemption: boolean };
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly requestId?: string) {
    super(message);
  }
}

export async function adminRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const url = new URL(path, location.origin);
  if (!path.startsWith('/v1/admin/') || url.origin !== location.origin || !url.pathname.startsWith('/v1/admin/')) {
    throw new Error('Invalid admin API path');
  }
  const headers = new Headers(options.headers);
  if (options.body) headers.set('Content-Type', 'application/json');
  const response = await fetch(url, { ...options, headers, redirect: 'error', cache: 'no-store' });
  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    throw new ApiError(response.status, body?.error?.code ?? 'REQUEST_FAILED',
      body?.error?.message ?? '请求失败，请重试。',
      body?.error?.requestId ?? response.headers.get('X-Request-Id') ?? undefined);
  }
  return body;
}

export function errorMessage(error: unknown) {
  if (!(error instanceof ApiError)) return '无法连接后台服务，请重试。';
  const labels: Record<string, string> = {
    UNAUTHENTICATED: '登录已过期，请重新登录。',
    FORBIDDEN: '当前账号没有此操作权限。',
    ACCOUNT_SUSPENDED: '当前账号已停用。',
    ACCOUNT_NOT_FOUND: '账号不存在。',
    INVITATION_NOT_FOUND: '邀请不存在。',
    LAST_ACTIVE_OWNER: '至少保留一位启用的所有者。',
    REVISION_CONFLICT: '记录已更新，请核对最新数据后重试。',
    REQUIREMENT_NOT_FOUND: '需求不存在，或状态已变化。',
    REQUEST_TOO_LARGE: '提交内容过大，请精简后重试。',
    INVALID_STATUS_TRANSITION: '记录状态已变化，或已处于所选状态。',
    INVALID_REQUEST: '请求参数有误，请检查后重试。',
  };
  const message = error.status === 401 ? labels.UNAUTHENTICATED : labels[error.code] ?? error.message;
  return error.requestId ? `${message}（请求 ID ${error.requestId}）` : message;
}

const dateFormat = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export const dateLabel = (value?: string | null) => value ? dateFormat.format(new Date(value)) : '—';
export const payload = (method: 'POST' | 'PUT' | 'PATCH', data: object): RequestInit =>
  ({ method, body: JSON.stringify(data) });
