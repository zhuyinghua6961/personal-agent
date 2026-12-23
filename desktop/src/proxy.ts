import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { effectiveAllowInsecureTls, normalizeServerOrigin } from './config';
import { parseTokenExpiry, SessionStore } from './session';

const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 8_000;

const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'origin',
  'referer',
  'cookie',
  'authorization',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'upgrade',
  'content-length',
  'accept-encoding',
  'x-personal-agent-local-device',
  'x-personal-agent-local-result',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'strict-transport-security',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

const insecureLoopbackAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });

export interface ProxyTarget {
  origin: string;
  allowInsecureLoopbackTls: boolean;
}

export type RoutePlan =
  | { kind: 'blocked'; status: number; code: string; message: string }
  | { kind: 'activity' }
  | { kind: 'destination'; upstreamPath: string }
  | { kind: 'login'; upstreamPath: string }
  | { kind: 'logout'; upstreamPath: string }
  | { kind: 'public'; upstreamPath: string }
  | { kind: 'auth'; upstreamPath: string };

export function planUpstreamRoute(method: string, pathname: string): RoutePlan {
  const upper = method.toUpperCase();
  if (pathname === '/v1/admin' || pathname.startsWith('/v1/admin/')) {
    return {
      kind: 'blocked',
      status: 403,
      code: 'ADMIN_WEB_ONLY',
      message: '管理后台请使用浏览器打开服务器 /admin/ 地址访问。',
    };
  }
  if (upper === 'POST' && pathname === '/v1/session/challenge') {
    return { kind: 'public', upstreamPath: '/v1/mobile/session/challenge' };
  }
  if (upper === 'POST' && pathname === '/v1/session/login') {
    return { kind: 'login', upstreamPath: '/v1/mobile/session/login' };
  }
  if (upper === 'POST' && pathname === '/v1/session/logout') {
    return { kind: 'logout', upstreamPath: '/v1/mobile/session/logout' };
  }
  if ((upper === 'GET' || upper === 'HEAD') && pathname === '/v1/session/destination') {
    return { kind: 'destination', upstreamPath: '/v1/profile' };
  }
  if (upper === 'POST' && pathname === '/v1/session/activity') {
    return { kind: 'activity' };
  }
  if (upper === 'POST') {
    if (
      pathname === '/v1/account/register/code' ||
      pathname === '/v1/account/register/confirm' ||
      pathname === '/v1/account/reset/code' ||
      pathname === '/v1/account/reset/confirm'
    ) {
      return { kind: 'public', upstreamPath: '/v1/mobile' + pathname.slice('/v1'.length) };
    }
  }
  if ((upper === 'GET' || upper === 'HEAD') && pathname === '/v1/account/capabilities') {
    return { kind: 'public', upstreamPath: pathname };
  }
  if (pathname.startsWith('/v1/public/')) {
    return { kind: 'public', upstreamPath: pathname };
  }
  return { kind: 'auth', upstreamPath: pathname };
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function buildUpstreamHeaders(input: Headers, bodyLength?: number, bearer?: string, mainProcess = false): Record<string, string> {
  const out: Record<string, string> = {};
  input.forEach((value, key) => {
    const lower = key.toLowerCase();
    if ((STRIPPED_REQUEST_HEADERS.has(lower) && !(mainProcess && lower.startsWith('x-personal-agent-local-'))) || lower.startsWith('sec-fetch-') || lower.startsWith('sec-ch-')) {
      return;
    }
    out[lower] = value;
  });
  out['accept-encoding'] = 'identity';
  if (bearer) {
    out['authorization'] = `Bearer ${bearer}`;
  }
  if (bodyLength !== undefined) {
    out['content-length'] = String(bodyLength);
  }
  return out;
}

function toResponseHeaders(incoming: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming)) {
    const lower = key.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower) || value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(lower, item);
    } else {
      headers.set(lower, value);
    }
  }
  if (!headers.has('cache-control')) {
    headers.set('cache-control', 'no-store');
  }
  return headers;
}

interface RawUpstreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}

function sendUpstreamRequest(
  target: ProxyTarget,
  method: string,
  pathAndSearch: string,
  headers: Record<string, string>,
  body?: Buffer,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<RawUpstreamResponse> {
  const url = new URL(pathAndSearch, target.origin);
  const isHttps = url.protocol === 'https:';
  const lib = isHttps ? https : http;
  const agent = isHttps && effectiveAllowInsecureTls(target.origin, target.allowInsecureLoopbackTls)
    ? insecureLoopbackAgent
    : undefined;

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = lib.request(
      url,
      { method, headers, agent },
      (res) => {
        done(() => resolve({ status: res.statusCode ?? 502, headers: res.headers, stream: res }));
      },
    );
    if (timeoutMs) {
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error('REQUEST_TIMEOUT'));
      });
    }
    const onAbort = () => req.destroy(new Error('ABORTED'));
    if (signal) {
      if (signal.aborted) {
        onAbort();
        done(() => reject(new Error('ABORTED')));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      done(() => reject(err));
    });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    if (body && body.length > 0) {
      req.write(body);
    }
    req.end();
  });
}

async function readStreamBuffer(stream: http.IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new Error('RESPONSE_TOO_LARGE');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readRequestBody(request: Request): Promise<Buffer | null> {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return Buffer.alloc(0);
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
    return null;
  }
  const ab = await request.arrayBuffer();
  if (ab.byteLength > MAX_REQUEST_BODY_BYTES) {
    return null;
  }
  return Buffer.from(ab);
}

function incomingToWebResponse(upstream: RawUpstreamResponse, method: string): Response {
  const status = upstream.status;
  const headers = toResponseHeaders(upstream.headers);
  if (method.toUpperCase() === 'HEAD' || status === 204 || status === 304) {
    upstream.stream.resume();
    return new Response(null, { status, headers });
  }
  const webStream = Readable.toWeb(upstream.stream) as ReadableStream<Uint8Array>;
  return new Response(webStream, { status, headers });
}

export async function probeServer(
  rawOrigin: string,
  allowInsecureLoopbackTls: boolean,
): Promise<{ ok: true; origin: string; selfServiceEnabled: boolean } | { ok: false; message: string }> {
  let normalized;
  try {
    normalized = normalizeServerOrigin(rawOrigin);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '服务器地址无效。' };
  }
  const target: ProxyTarget = {
    origin: normalized.origin,
    allowInsecureLoopbackTls: effectiveAllowInsecureTls(normalized.origin, allowInsecureLoopbackTls),
  };
  try {
    const res = await sendUpstreamRequest(
      target,
      'GET',
      '/v1/account/capabilities',
      { accept: 'application/json', 'accept-encoding': 'identity' },
      undefined,
      undefined,
      PROBE_TIMEOUT_MS,
    );
    const raw = await readStreamBuffer(res.stream, 64 * 1024);
    if (res.status < 200 || res.status >= 300) {
      return { ok: false, message: `服务器返回状态 ${res.status}，请确认地址是否为 Personal Agent 服务。` };
    }
    const data = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    if (typeof data?.selfServiceEnabled !== 'boolean') {
      return { ok: false, message: '该地址未返回有效的 Personal Agent 接口响应。' };
    }
    return { ok: true, origin: normalized.origin, selfServiceEnabled: data.selfServiceEnabled };
  } catch (error) {
    const code = error && typeof error === 'object' ? String((error as NodeJS.ErrnoException).code ?? '') : '';
    const msg = error instanceof Error ? error.message : '';
    if (code.includes('CERT') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') {
      return {
        ok: false,
        message: normalized.isLoopback
          ? 'TLS 证书不受信任。如果是本地开发自签名证书，可勾选「允许本地回环自签名证书」后重试。'
          : '服务器 TLS 证书校验失败，请检查 HTTPS 证书配置。',
      };
    }
    if (msg === 'REQUEST_TIMEOUT' || code === 'ETIMEDOUT') {
      return { ok: false, message: '连接服务器超时，请检查网络或地址。' };
    }
    return { ok: false, message: '无法连接到服务器，请确认地址可访问且服务已启动。' };
  }
}

export class ApiProxy {
  constructor(
    private readonly getTarget: () => ProxyTarget | null,
    private readonly session: SessionStore,
  ) {}

  async refreshSession(target: ProxyTarget): Promise<boolean> {
    return this.session.runSingleFlightRefresh(async (refreshToken, epoch) => {
      const payload = Buffer.from(JSON.stringify({ refreshToken }), 'utf8');
      let res: RawUpstreamResponse;
      try {
        res = await sendUpstreamRequest(
          target,
          'POST',
          '/v1/mobile/session/refresh',
          {
            'content-type': 'application/json',
            'content-length': String(payload.length),
            'accept-encoding': 'identity',
          },
          payload,
          undefined,
          DEFAULT_CONTROL_TIMEOUT_MS,
        );
      } catch {
        // Transient network failure: do not wipe refresh token so user can retry when back online.
        return false;
      }
      const raw = await readStreamBuffer(res.stream, 128 * 1024).catch(() => Buffer.alloc(0));
      if (res.status === 401 || res.status === 403) {
        if (this.session.getEpoch() === epoch) {
          this.session.clear();
        }
        return false;
      }
      if (res.status < 200 || res.status >= 300) {
        return false;
      }
      try {
        const data = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (typeof data.accessToken !== 'string' || typeof data.refreshToken !== 'string') {
          if (this.session.getEpoch() === epoch) {
            this.session.clear();
          }
          return false;
        }
        return this.session.setTokens(
          {
            accessToken: data.accessToken,
            accessExpiresAt: parseTokenExpiry(data.accessExpiresAt),
            refreshToken: data.refreshToken,
            refreshExpiresAt: parseTokenExpiry(data.refreshExpiresAt),
          },
          epoch,
        );
      } catch {
        return false;
      }
    });
  }

  async remoteLogoutCurrent(): Promise<void> {
    const target = this.getTarget();
    const accessToken = this.session.getAccessToken();
    const refreshToken = this.session.getRefreshToken();
    this.session.clear();
    if (!target || (!accessToken && !refreshToken)) return;
    const payload = refreshToken ? Buffer.from(JSON.stringify({ refreshToken }), 'utf8') : Buffer.alloc(0);
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };
    if (accessToken) headers['authorization'] = `Bearer ${accessToken}`;
    if (payload.length > 0) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    try {
      const res = await sendUpstreamRequest(
        target,
        'POST',
        '/v1/mobile/session/logout',
        headers,
        payload,
        undefined,
        5_000,
      );
      res.stream.resume();
    } catch {
      // Best-effort revocation; local tokens are already cleared.
    }
  }

  private async ensureAccessToken(target: ProxyTarget): Promise<string | undefined> {
    if (this.session.shouldProactivelyRefresh()) {
      await this.refreshSession(target);
    }
    return this.session.getAccessToken();
  }

  async handle(request: Request, expectedOrigin?: string): Promise<Response> {
    const target = this.getTarget();
    if (!target) {
      return jsonError(503, 'SERVER_NOT_CONFIGURED', '尚未配置 Personal Agent 服务器地址。');
    }

    if (expectedOrigin !== undefined && expectedOrigin !== target.origin) {
      return jsonError(409, 'SERVER_CHANGED', '服务器已经切换。请切回原服务器后继续。');
    }

    const reqUrl = new URL(request.url);
    const method = request.method.toUpperCase();
    const plan = planUpstreamRoute(method, reqUrl.pathname);

    if (plan.kind === 'blocked') {
      return jsonError(plan.status, plan.code, plan.message);
    }

    if (plan.kind === 'activity') {
      if (!this.session.hasSession()) {
        return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
      }
      if (this.session.shouldProactivelyRefresh()) {
        void this.refreshSession(target);
      }
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }

    if (plan.kind === 'logout') {
      await this.remoteLogoutCurrent();
      return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
    }

    if (plan.kind === 'destination') {
      if (!this.session.hasSession()) {
        return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
      }
      let token = await this.ensureAccessToken(target);
      if (!token) {
        return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
      }
      try {
        let res = await sendUpstreamRequest(
          target,
          'GET',
          plan.upstreamPath,
          buildUpstreamHeaders(request.headers, undefined, token),
          undefined,
          request.signal,
          DEFAULT_CONTROL_TIMEOUT_MS,
        );
        if (res.status === 401 && this.session.hasValidRefreshToken()) {
          res.stream.resume();
          const refreshed = await this.refreshSession(target);
          if (!refreshed) {
            return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
          }
          token = this.session.getAccessToken();
          if (!token) {
            return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
          }
          res = await sendUpstreamRequest(
            target,
            'GET',
            plan.upstreamPath,
            buildUpstreamHeaders(request.headers, undefined, token),
            undefined,
            request.signal,
            DEFAULT_CONTROL_TIMEOUT_MS,
          );
        }
        if (res.status === 200) {
          res.stream.resume();
          return new Response(JSON.stringify({ path: '/' }), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          });
        }
        if (res.status === 401 || res.status === 403) {
          res.stream.resume();
          this.session.clear();
          return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
        }
        res.stream.resume();
        return jsonError(503, 'SERVER_UNAVAILABLE', '无法连接登录服务，请重试。');
      } catch {
        return jsonError(503, 'SERVER_UNAVAILABLE', '无法连接登录服务，请重试。');
      }
    }

    const rawBody = await readRequestBody(request);
    if (rawBody === null) {
      return jsonError(413, 'REQUEST_TOO_LARGE', '上传内容超出桌面端代理上限（64 MB）。');
    }

    if (plan.kind === 'login') {
      let bodyObj: Record<string, unknown>;
      try {
        bodyObj = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
      } catch {
        return jsonError(400, 'INVALID_REQUEST', '请检查表单内容');
      }
      // Strip Web-only fields such as adminPath; mobile login strictly allowlists fields.
      const filtered: Record<string, unknown> = {};
      for (const key of ['username', 'password', 'code', 'challengeId']) {
        if (key in bodyObj && bodyObj[key] !== undefined) filtered[key] = bodyObj[key];
      }
      const loginPayload = Buffer.from(JSON.stringify(filtered), 'utf8');
      try {
        const res = await sendUpstreamRequest(
          target,
          'POST',
          plan.upstreamPath,
          {
            'content-type': 'application/json',
            'content-length': String(loginPayload.length),
            'accept-encoding': 'identity',
          },
          loginPayload,
          request.signal,
          DEFAULT_CONTROL_TIMEOUT_MS,
        );
        const outBuf = await readStreamBuffer(res.stream, 128 * 1024);
        if (res.status < 200 || res.status >= 300) {
          return new Response(new Uint8Array(outBuf), {
            status: res.status,
            headers: toResponseHeaders(res.headers),
          });
        }
        const data = JSON.parse(outBuf.toString('utf8')) as Record<string, unknown>;
        if (typeof data.path === 'string' && data.path.startsWith('/admin/')) {
          return jsonError(403, 'ADMIN_WEB_ONLY', '管理员账号请使用浏览器访问服务器 /admin/ 管理后台。');
        }
        if (typeof data.accessToken !== 'string' || typeof data.refreshToken !== 'string') {
          return jsonError(502, 'INVALID_LOGIN_RESPONSE', '登录服务返回格式异常。');
        }
        this.session.setTokens({
          accessToken: data.accessToken,
          accessExpiresAt: parseTokenExpiry(data.accessExpiresAt),
          refreshToken: data.refreshToken,
          refreshExpiresAt: parseTokenExpiry(data.refreshExpiresAt),
        });
        return new Response(JSON.stringify({ path: typeof data.path === 'string' ? data.path : '/' }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        });
      } catch {
        return jsonError(503, 'SERVER_UNAVAILABLE', '无法连接登录服务，请重试。');
      }
    }

    const pathAndSearch = plan.upstreamPath + reqUrl.search;
    if (plan.kind === 'public') {
      try {
        const res = await sendUpstreamRequest(
          target,
          method,
          pathAndSearch,
          buildUpstreamHeaders(request.headers, rawBody.length),
          rawBody,
          request.signal,
        );
        return incomingToWebResponse(res, method);
      } catch {
        return jsonError(502, 'UPSTREAM_ERROR', '无法连接到服务器，请检查网络或切换服务器。');
      }
    }

    // Authenticated user API request with single-flight refresh & single retry on 401.
    if (!this.session.hasSession()) {
      return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
    }
    let token = await this.ensureAccessToken(target);
    if (!token) {
      return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
    }
    try {
      let res = await sendUpstreamRequest(
        target,
        method,
        pathAndSearch,
        buildUpstreamHeaders(request.headers, rawBody.length, token, expectedOrigin !== undefined),
        rawBody,
        request.signal,
      );
      if (res.status === 401 && this.session.hasValidRefreshToken()) {
        res.stream.resume();
        const refreshed = await this.refreshSession(target);
        if (!refreshed) {
          return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
        }
        token = this.session.getAccessToken();
        if (!token) {
          return jsonError(401, 'UNAUTHENTICATED', '登录已过期，请重新登录');
        }
        res = await sendUpstreamRequest(
          target,
          method,
          pathAndSearch,
          buildUpstreamHeaders(request.headers, rawBody.length, token, expectedOrigin !== undefined),
          rawBody,
          request.signal,
        );
        if (res.status === 401) {
          this.session.clear();
        }
      }
      return incomingToWebResponse(res, method);
    } catch (error) {
      if (request.signal.aborted || (error instanceof Error && error.message === 'ABORTED')) {
        return new Response(null, { status: 499 });
      }
      return jsonError(502, 'UPSTREAM_ERROR', '无法连接到服务器，请检查网络或切换服务器。');
    }
  }
}
