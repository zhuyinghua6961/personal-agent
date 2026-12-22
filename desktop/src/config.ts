import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const APP_SCHEME = 'app';
export const APP_HOST = 'personal-agent';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const SETUP_PATH = '/__desktop/setup';
export const UPDATES_PATH = '/__desktop/updates';

export function isAppUrl(url: URL): boolean {
  return url.protocol === `${APP_SCHEME}:` && url.host === APP_HOST && !url.username && !url.password;
}

export function isAppOrigin(raw: string): boolean {
  if (!raw) return false;
  try {
    return isAppUrl(new URL(raw));
  } catch {
    return false;
  }
}

export interface WindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface DesktopConfig {
  localMode?: boolean;
  serverOrigin?: string;
  allowInsecureLoopbackTls?: boolean;
  updateFeedUrl?: string;
  windowBounds?: WindowBounds;
  encryptedRefreshToken?: string;
  refreshExpiresAt?: number;
}

export interface NormalizedServerOrigin {
  origin: string;
  hostname: string;
  isLoopback: boolean;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function normalizeServerOrigin(raw: string): NormalizedServerOrigin {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('请输入服务器地址。');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('服务器地址格式无效，请输入完整地址，例如 https://agent.example.com。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('服务器地址不能包含账号或密码。');
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('请填写服务器根地址（不含路径、参数或锚点）。');
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'http:') {
    if (!loopback) {
      throw new Error('远程服务器必须使用 HTTPS 协议。');
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error('仅支持 HTTPS 协议（本地回环地址可使用 HTTP）。');
  }
  return {
    origin: parsed.origin,
    hostname: parsed.hostname,
    isLoopback: loopback,
  };
}

export function sanitizeExternalUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function effectiveAllowInsecureTls(origin: string, flag?: boolean): boolean {
  if (!flag) return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:' && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export const DEFAULT_WINDOW_BOUNDS: WindowBounds = {
  width: 1200,
  height: 820,
};

export function clampWindowBounds(
  saved: WindowBounds | undefined,
  workAreas: DisplayWorkArea[],
): WindowBounds {
  const minWidth = 760;
  const minHeight = 560;
  if (!saved || typeof saved.width !== 'number' || typeof saved.height !== 'number') {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
  const width = Math.max(minWidth, Math.round(saved.width));
  const height = Math.max(minHeight, Math.round(saved.height));
  if (typeof saved.x !== 'number' || typeof saved.y !== 'number' || workAreas.length === 0) {
    return { width, height, maximized: saved.maximized === true };
  }
  const cx = saved.x + width / 2;
  const cy = saved.y + height / 2;
  const matching = workAreas.find(
    (area) => cx >= area.x && cx < area.x + area.width && cy >= area.y && cy < area.y + area.height,
  );
  if (matching) {
    const clampedW = Math.min(width, matching.width);
    const clampedH = Math.min(height, matching.height);
    const clampedX = Math.max(matching.x, Math.min(saved.x, matching.x + matching.width - clampedW));
    const clampedY = Math.max(matching.y, Math.min(saved.y, matching.y + matching.height - clampedH));
    return {
      x: Math.round(clampedX),
      y: Math.round(clampedY),
      width: Math.round(clampedW),
      height: Math.round(clampedH),
      maximized: saved.maximized === true,
    };
  }
  const primary = workAreas[0];
  return {
    width: Math.min(width, primary.width),
    height: Math.min(height, primary.height),
    maximized: saved.maximized === true,
  };
}

export function loadConfig(filePath: string): DesktopConfig {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const obj = parsed as Record<string, unknown>;
    const cfg: DesktopConfig = {};
    if (typeof obj.localMode === 'boolean') cfg.localMode = obj.localMode;
    if (typeof obj.serverOrigin === 'string' && obj.serverOrigin.trim()) {
      try {
        cfg.serverOrigin = normalizeServerOrigin(obj.serverOrigin).origin;
      } catch {
        // Ignore corrupted origin so user is prompted to configure again.
      }
    }
    if (typeof obj.allowInsecureLoopbackTls === 'boolean' && cfg.serverOrigin) {
      cfg.allowInsecureLoopbackTls = effectiveAllowInsecureTls(cfg.serverOrigin, obj.allowInsecureLoopbackTls);
    }
    if (typeof obj.updateFeedUrl === 'string' && obj.updateFeedUrl.trim()) {
      try {
        const u = new URL(obj.updateFeedUrl.trim());
        const loopback = isLoopbackHost(u.hostname);
        if (!u.username && !u.password && !u.hash && (u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) {
          cfg.updateFeedUrl = u.href;
        }
      } catch {
        // Ignore corrupted update feed URL.
      }
    }
    if (obj.windowBounds && typeof obj.windowBounds === 'object' && !Array.isArray(obj.windowBounds)) {
      const wb = obj.windowBounds as Record<string, unknown>;
      if (typeof wb.width === 'number' && typeof wb.height === 'number') {
        cfg.windowBounds = {
          width: wb.width,
          height: wb.height,
          ...(typeof wb.x === 'number' ? { x: wb.x } : {}),
          ...(typeof wb.y === 'number' ? { y: wb.y } : {}),
          ...(typeof wb.maximized === 'boolean' ? { maximized: wb.maximized } : {}),
        };
      }
    }
    if (typeof obj.encryptedRefreshToken === 'string' && obj.encryptedRefreshToken) {
      cfg.encryptedRefreshToken = obj.encryptedRefreshToken;
    }
    if (typeof obj.refreshExpiresAt === 'number' && Number.isFinite(obj.refreshExpiresAt)) {
      cfg.refreshExpiresAt = obj.refreshExpiresAt;
    }
    return cfg;
  } catch {
    return {};
  }
}

export function saveConfig(filePath: string, config: DesktopConfig): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tempPath, JSON.stringify(config, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tempPath, filePath);
}
