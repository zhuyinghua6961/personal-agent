import { isIP } from 'node:net';
import type { BrowserAddressZone } from '../../frontend/user/src/desktopLocal/contract';
import { publicBrowserAddress, publicHostname } from './local-browser-egress';

export type ClassifiedInteractiveUrl =
  | { ok: true; url: URL; zone: BrowserAddressZone; origin: string }
  | { ok: false; reason: string };

const blockedTlds = new Set(['onion', 'invalid']);
const privateTlds = new Set(['local', 'internal', 'lan', 'home', 'corp', 'intranet', 'localdomain', 'arpa', 'test']);

function stripHostDecorations(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/u, '');
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

export function isLoopbackHost(rawHost: string): boolean {
  const host = stripHostDecorations(rawHost);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const mapped = host.startsWith('::ffff:') ? host.slice(7) : host;
  if (isIP(mapped) === 4 && mapped.startsWith('127.')) return true;
  return false;
}

export function classifyInteractiveHost(rawHost: string): BrowserAddressZone | 'blocked' {
  const host = stripHostDecorations(rawHost);
  if (!host || /\s/u.test(host)) return 'blocked';
  if (isLoopbackHost(host)) return 'loopback';

  const family = isIP(host);
  if (family !== 0) {
    return publicBrowserAddress(host) ? 'public' : 'private';
  }

  const lastDot = host.lastIndexOf('.');
  if (lastDot < 0) {
    return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(host) ? 'private' : 'blocked';
  }
  const tld = host.slice(lastDot + 1);
  if (blockedTlds.has(tld)) return 'blocked';
  if (privateTlds.has(tld)) return 'private';
  return publicHostname(host) ? 'public' : 'blocked';
}

export function classifyInteractiveUrl(raw: string): ClassifiedInteractiveUrl {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return { ok: false, reason: '请输入有效的网页地址。' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: '网址格式无效。' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: '内置浏览器仅支持 HTTP(S) 网页地址。' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: '不允许访问包含用户名或密码的链接。' };
  }
  const zone = classifyInteractiveHost(parsed.hostname);
  if (zone === 'blocked') {
    return { ok: false, reason: '该目标地址不受内置浏览器支持。' };
  }
  return { ok: true, url: parsed, zone, origin: parsed.origin };
}

function extractCandidateHost(raw: string): string {
  const authority = raw.split(/[/?#]/u, 1)[0] ?? '';
  if (!authority) return '';
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return end > 0 ? authority.slice(1, end) : '';
  }
  const colon = authority.indexOf(':');
  return colon >= 0 ? authority.slice(0, colon) : authority;
}

export function normalizeInteractiveAddress(raw: string): ClassifiedInteractiveUrl {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: '请输入网址。' };
  if (/[\s\u0000-\u001f\u007f]/u.test(trimmed)) {
    return { ok: false, reason: '网址不能包含空格或控制字符。' };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) {
    // Handle shorthand like "localhost:5173" or "127.0.0.1:3000" where host:port looks like a scheme.
    if (!/^https?:/iu.test(trimmed) && /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|\d{1,3}(?:\.\d{1,3}){3}):\d+(?:[/?#]|$)/iu.test(trimmed)) {
      return classifyInteractiveUrl('http://' + trimmed);
    }
    return classifyInteractiveUrl(trimmed);
  }
  const candidateHost = extractCandidateHost(trimmed);
  const hostZone = classifyInteractiveHost(candidateHost);
  if (hostZone === 'blocked') {
    return { ok: false, reason: '请输入有效的公开网址、localhost 或内网地址。' };
  }
  const scheme = hostZone === 'public' ? 'https://' : 'http://';
  return classifyInteractiveUrl(scheme + trimmed);
}

/**
 * Cross-origin network firewall for the interactive sidebar browser:
 * - Public main pages may never reach loopback or private/LAN addresses (prevents cross-site SSRF).
 * - Private/loopback main pages may reach public CDNs, loopback (when main is loopback),
 *   and explicitly approved private origins, but never unapproved private origins.
 */
export function shouldBlockInteractiveRequest(
  mainZone: BrowserAddressZone | undefined,
  requestUrl: string,
  allowedPrivateOrigins: ReadonlySet<string>,
  resourceType?: string,
): boolean {
  if (!requestUrl) return true;
  if (requestUrl === 'about:blank') return false;

  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return true;
  }

  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
    return resourceType === 'mainFrame';
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    return true;
  }
  if (parsed.username || parsed.password) {
    return true;
  }

  const targetZone = classifyInteractiveHost(parsed.hostname);
  if (targetZone === 'blocked') return true;
  if (targetZone === 'public') return false;

  // Hard red line: a public page can NEVER reach loopback or private/LAN targets.
  if (mainZone === 'public' || !mainZone) {
    return true;
  }

  if (targetZone === 'loopback') {
    // Allow loopback dev apps (e.g. localhost:5173 -> localhost:3000) and explicitly approved LAN pages talking to loopback only if loopback main.
    return mainZone !== 'loopback';
  }

  // targetZone === 'private': must match an origin explicitly approved by the user.
  const httpOrigin = `${parsed.protocol === 'wss:' ? 'https:' : parsed.protocol === 'ws:' ? 'http:' : parsed.protocol}//${parsed.host}`;
  return !allowedPrivateOrigins.has(httpOrigin);
}
