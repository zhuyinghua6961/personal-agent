import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { basename, join, resolve, sep } from 'node:path';
import { effectiveAllowInsecureTls, isLoopbackHost } from './config';

export const DESKTOP_UPDATE_PATH = '/download/desktop';
const CHECK_TIMEOUT_MS = 12_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const insecureLoopbackAgent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'ready_to_install'
  | 'failed'
  | 'unavailable';

export interface DesktopReleaseInfo {
  versionName: string;
  versionCode: number;
  notes: string;
  downloadUrl: string;
  fileName: string;
  sha256?: string;
  releaseDate?: string;
}

export interface UpdateState {
  phase: UpdatePhase;
  currentVersionName: string;
  currentVersionCode: number;
  platformKey: string;
  sourceUrl?: string;
  release?: DesktopReleaseInfo;
  downloadedBytes: number;
  totalBytes: number | null;
  filePath?: string;
  canResume: boolean;
  message?: string;
  checkedAt?: number;
}

export interface CheckUpdateInput {
  serverOrigin?: string;
  customFeedUrl?: string;
  allowInsecureLoopbackTls: boolean;
  currentVersionName: string;
  currentVersionCode: number;
  platform?: NodeJS.Platform;
  arch?: string;
}

export interface DownloadPartMeta {
  url: string;
  versionName: string;
  versionCode: number;
  fileName: string;
  etag?: string;
  lastModified?: string;
  totalBytes?: number | null;
}

export function normalizeUpdateFeedUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('更新源地址格式无效，请输入完整 URL。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('更新源地址不能包含账号或密码。');
  }
  if (parsed.hash) {
    throw new Error('更新源地址不能包含锚点（#）。');
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('远程更新源必须使用 HTTPS 协议。');
  }
  return parsed.href;
}

export function isAllowedDownloadUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'https:') return true;
    return parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function defaultFileName(urlStr: string, versionName: string, platformKey: string): string {
  try {
    const parsed = new URL(urlStr);
    const tail = decodeURIComponent(basename(parsed.pathname));
    const cleaned = sanitizeFileName(tail);
    if (cleaned && /\.(dmg|zip|exe|msi|appimage|deb)$/i.test(cleaned)) {
      return cleaned;
    }
  } catch {
    // Fallback below.
  }
  const ext = platformKey.startsWith('darwin')
    ? '.dmg'
    : platformKey.startsWith('win32')
      ? '.exe'
      : '.AppImage';
  return sanitizeFileName(`Personal-Agent-${versionName}-${platformKey}${ext}`);
}

export function sanitizeFileName(raw: string): string {
  const base = basename(raw.replace(/\\/g, '/'))
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base || base === '.' || base === '..') return 'personal-agent-update';
  return base.slice(0, 140);
}

export function safeUpdateFilePath(updatesDir: string, fileName: string): string {
  const root = resolve(updatesDir);
  const candidate = resolve(root, sanitizeFileName(fileName));
  if (!candidate.startsWith(root + sep)) {
    throw new Error('非法的更新文件路径。');
  }
  return candidate;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function compareVersionNames(a: string, b: string): number {
  const parse = (v: string) =>
    v.trim().replace(/^v/i, '').split('-')[0].split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

export function parseUpdatePayload(
  raw: unknown,
  baseUrl: string,
  platformKey: string,
  currentVersionName: string,
  currentVersionCode: number,
): DesktopReleaseInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('更新响应格式无效。');
  }
  const obj = raw as Record<string, unknown>;

  // Dynamic endpoint response (mirrors Android /download?versionCode=...).
  if (typeof obj.updateAvailable === 'boolean') {
    if (!obj.updateAvailable) return null;
    const versionName = typeof obj.versionName === 'string' ? obj.versionName.trim() : '';
    const versionCode = typeof obj.versionCode === 'number' && Number.isInteger(obj.versionCode) ? obj.versionCode : 0;
    const rawUrl = typeof obj.downloadUrl === 'string' ? obj.downloadUrl.trim() : '';
    if (!versionName || !rawUrl) {
      throw new Error('服务端返回的更新信息不完整。');
    }
    const resolvedUrl = new URL(rawUrl, baseUrl).href;
    if (!isAllowedDownloadUrl(resolvedUrl)) {
      throw new Error('安装包下载地址必须使用 HTTPS 协议。');
    }
    const sha = normalizeSha256(obj.sha256);
    const notes = typeof obj.notes === 'string' ? obj.notes.trim() : '';
    const releaseDate = typeof obj.releaseDate === 'string' ? obj.releaseDate.trim() : undefined;
    const fileName = typeof obj.fileName === 'string' && obj.fileName.trim()
      ? sanitizeFileName(obj.fileName)
      : defaultFileName(resolvedUrl, versionName, platformKey);
    return {
      versionName,
      versionCode: versionCode > 0 ? versionCode : currentVersionCode + 1,
      notes,
      downloadUrl: resolvedUrl,
      fileName,
      ...(sha ? { sha256: sha } : {}),
      ...(releaseDate ? { releaseDate } : {}),
    };
  }

  // Static JSON manifest response with per-platform artifacts.
  const versionName = typeof obj.versionName === 'string' ? obj.versionName.trim() : '';
  const versionCode = typeof obj.versionCode === 'number' && Number.isInteger(obj.versionCode) ? obj.versionCode : 0;
  if (!versionName || !obj.artifacts || typeof obj.artifacts !== 'object' || Array.isArray(obj.artifacts)) {
    throw new Error('更新清单格式无效。');
  }
  const isNewer = versionCode > 0
    ? versionCode > currentVersionCode
    : compareVersionNames(versionName, currentVersionName) > 0;
  if (!isNewer) return null;

  const artifacts = obj.artifacts as Record<string, unknown>;
  const entry = artifacts[platformKey];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`新版本 ${versionName} 暂无适配当前平台（${platformKey}）的安装包。`);
  }
  const art = entry as Record<string, unknown>;
  const rawUrl = typeof art.url === 'string' ? art.url.trim() : '';
  if (!rawUrl) {
    throw new Error(`新版本 ${versionName} 的安装包地址为空。`);
  }
  const resolvedUrl = new URL(rawUrl, baseUrl).href;
  if (!isAllowedDownloadUrl(resolvedUrl)) {
    throw new Error('安装包下载地址必须使用 HTTPS 协议。');
  }
  const sha = normalizeSha256(art.sha256);
  const notes = typeof obj.notes === 'string' ? obj.notes.trim() : '';
  const releaseDate = typeof obj.releaseDate === 'string' ? obj.releaseDate.trim() : undefined;
  const fileName = typeof art.fileName === 'string' && art.fileName.trim()
    ? sanitizeFileName(art.fileName)
    : defaultFileName(resolvedUrl, versionName, platformKey);
  return {
    versionName,
    versionCode: versionCode > 0 ? versionCode : currentVersionCode + 1,
    notes,
    downloadUrl: resolvedUrl,
    fileName,
    ...(sha ? { sha256: sha } : {}),
    ...(releaseDate ? { releaseDate } : {}),
  };
}

function normalizeSha256(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !SHA256_PATTERN.test(raw.trim())) {
    throw new Error('更新信息中的 SHA-256 校验值格式无效。');
  }
  return raw.trim().toLowerCase();
}

function requestWithRedirects(
  urlStr: string,
  headers: Record<string, string>,
  allowInsecureLoopbackTls: boolean,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  redirectsLeft = MAX_REDIRECTS,
): Promise<{ res: http.IncomingMessage; finalUrl: string }> {
  if (!isAllowedDownloadUrl(urlStr)) {
    return Promise.reject(new Error('下载地址仅支持 HTTPS（或本地回环 HTTP）。'));
  }
  const url = new URL(urlStr);
  const isHttps = url.protocol === 'https:';
  const lib = isHttps ? https : http;
  const agent = isHttps && effectiveAllowInsecureTls(url.origin, allowInsecureLoopbackTls)
    ? insecureLoopbackAgent
    : undefined;

  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const req = lib.request(url, { method: 'GET', headers, agent }, (res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && location) {
        res.resume();
        if (redirectsLeft <= 0) {
          done(() => reject(new Error('下载重定向次数过多。')));
          return;
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, url).href;
        } catch {
          done(() => reject(new Error('下载重定向地址无效。')));
          return;
        }
        if (isHttps && !isLoopbackHost(new URL(nextUrl).hostname) && new URL(nextUrl).protocol !== 'https:') {
          done(() => reject(new Error('拒绝从 HTTPS 重定向降级到 HTTP。')));
          return;
        }
        if (signal) signal.removeEventListener('abort', onAbort);
        requestWithRedirects(nextUrl, headers, allowInsecureLoopbackTls, signal, timeoutMs, redirectsLeft - 1)
          .then((result) => done(() => resolvePromise(result)))
          .catch((err) => done(() => reject(err)));
        return;
      }
      done(() => resolvePromise({ res, finalUrl: url.href }));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('NETWORK_TIMEOUT'));
    });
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
    req.end();
  });
}

function parseContentRangeTotal(header: string | undefined): number | null {
  if (!header) return null;
  const m = /\/(\d+)$/.exec(header.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

export function buildCheckUrl(input: CheckUpdateInput): string | null {
  const platform = input.platform ?? process.platform;
  const arch = input.arch ?? process.arch;
  let base: string;
  if (input.customFeedUrl && input.customFeedUrl.trim()) {
    base = normalizeUpdateFeedUrl(input.customFeedUrl);
  } else if (input.serverOrigin) {
    base = new URL(DESKTOP_UPDATE_PATH, input.serverOrigin).href;
  } else {
    return null;
  }
  const url = new URL(base);
  url.searchParams.set('platform', platform);
  url.searchParams.set('arch', arch);
  url.searchParams.set('versionName', input.currentVersionName);
  url.searchParams.set('versionCode', String(input.currentVersionCode));
  return url.href;
}

export class DesktopUpdater {
  private state: UpdateState;
  private abortController: AbortController | null = null;
  private pauseRequested = false;
  private cancelRequested = false;
  private activeJob: Promise<void> | null = null;
  private allowInsecureLoopbackTls = false;

  constructor(
    private readonly updatesDir: string,
    private readonly currentVersionName: string,
    private readonly currentVersionCode: number,
    private readonly onStateChange: (state: UpdateState) => void,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly arch: string = process.arch,
  ) {
    this.state = {
      phase: 'idle',
      currentVersionName,
      currentVersionCode,
      platformKey: `${platform}-${arch}`,
      downloadedBytes: 0,
      totalBytes: null,
      canResume: false,
    };
  }

  getState(): UpdateState {
    return { ...this.state };
  }

  private emit(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    this.onStateChange(this.getState());
  }

  private pathsFor(fileName: string, versionCode: number) {
    const versionDir = resolve(this.updatesDir, String(Math.max(1, Math.floor(versionCode))));
    const finalPath = safeUpdateFilePath(versionDir, fileName);
    return {
      versionDir,
      finalPath,
      partPath: finalPath + '.part',
      metaPath: finalPath + '.meta.json',
    };
  }

  private readPartMeta(metaPath: string): DownloadPartMeta | null {
    try {
      return JSON.parse(readFileSync(metaPath, 'utf8')) as DownloadPartMeta;
    } catch {
      return null;
    }
  }

  private removePartial(paths: { partPath: string; metaPath: string }): void {
    try { rmSync(paths.partPath, { force: true }); } catch { /* ignore */ }
    try { rmSync(paths.metaPath, { force: true }); } catch { /* ignore */ }
  }

  async checkForUpdates(input: Omit<CheckUpdateInput, 'currentVersionName' | 'currentVersionCode' | 'platform' | 'arch'>): Promise<UpdateState> {
    if (this.state.phase === 'downloading' || this.state.phase === 'verifying') {
      return this.getState();
    }
    this.allowInsecureLoopbackTls = input.allowInsecureLoopbackTls;
    let sourceUrl: string | null;
    try {
      sourceUrl = buildCheckUrl({
        ...input,
        currentVersionName: this.currentVersionName,
        currentVersionCode: this.currentVersionCode,
        platform: this.platform,
        arch: this.arch,
      });
    } catch (error) {
      this.emit({
        phase: 'failed',
        message: error instanceof Error ? error.message : '更新源地址无效。',
        checkedAt: Date.now(),
      });
      return this.getState();
    }
    if (!sourceUrl) {
      this.emit({
        phase: 'unavailable',
        message: '尚未配置服务器地址或自定义更新源。',
        checkedAt: Date.now(),
      });
      return this.getState();
    }

    this.emit({
      phase: 'checking',
      sourceUrl,
      message: '正在检查新版本…',
    });

    try {
      const { res, finalUrl } = await requestWithRedirects(
        sourceUrl,
        { accept: 'application/json', 'accept-encoding': 'identity' },
        this.allowInsecureLoopbackTls,
        undefined,
        CHECK_TIMEOUT_MS,
      );
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of res) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > 256 * 1024) {
          res.destroy();
          throw new Error('更新清单体积超出限制。');
        }
        chunks.push(buf);
      }
      const status = res.statusCode ?? 0;
      if (status === 404 || status === 501) {
        this.emit({
          phase: 'unavailable',
          release: undefined,
          filePath: undefined,
          downloadedBytes: 0,
          totalBytes: null,
          canResume: false,
          message: '当前服务器暂未发布桌面端自动更新接口，可稍后再试或在下方配置自定义 HTTPS 更新源。',
          checkedAt: Date.now(),
        });
        return this.getState();
      }
      if (status < 200 || status >= 300) {
        throw new Error(`检查更新失败（HTTP ${status}）。`);
      }
      const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
      const rawText = Buffer.concat(chunks).toString('utf8');
      if (contentType.includes('text/html') || /^\s*<!doctype\s+html|^\s*<html/i.test(rawText)) {
        this.emit({
          phase: 'unavailable',
          release: undefined,
          filePath: undefined,
          downloadedBytes: 0,
          totalBytes: null,
          canResume: false,
          message: '当前服务器暂未发布桌面端自动更新接口，可稍后再试或在下方配置自定义 HTTPS 更新源。',
          checkedAt: Date.now(),
        });
        return this.getState();
      }
      const rawJson = JSON.parse(rawText) as unknown;
      const release = parseUpdatePayload(
        rawJson,
        finalUrl,
        this.state.platformKey,
        this.currentVersionName,
        this.currentVersionCode,
      );
      if (!release) {
        this.emit({
          phase: 'up_to_date',
          release: undefined,
          filePath: undefined,
          downloadedBytes: 0,
          totalBytes: null,
          canResume: false,
          message: `当前已是最新版本 v${this.currentVersionName}。`,
          checkedAt: Date.now(),
        });
        return this.getState();
      }

      const paths = this.pathsFor(release.fileName, release.versionCode);
      if (existsSync(paths.finalPath)) {
        if (!release.sha256 || (await computeFileSha256(paths.finalPath)) === release.sha256) {
          const size = statSync(paths.finalPath).size;
          this.emit({
            phase: 'ready_to_install',
            release,
            filePath: paths.finalPath,
            downloadedBytes: size,
            totalBytes: size,
            canResume: false,
            message: `新版本 v${release.versionName} 安装包已就绪。`,
            checkedAt: Date.now(),
          });
          return this.getState();
        }
        rmSync(paths.finalPath, { force: true });
      }

      let resumeBytes = 0;
      let resumeTotal: number | null = null;
      const meta = this.readPartMeta(paths.metaPath);
      if (
        meta &&
        meta.url === release.downloadUrl &&
        meta.versionCode === release.versionCode &&
        existsSync(paths.partPath)
      ) {
        resumeBytes = statSync(paths.partPath).size;
        resumeTotal = meta.totalBytes ?? null;
      }

      this.emit({
        phase: resumeBytes > 0 ? 'paused' : 'available',
        release,
        filePath: undefined,
        downloadedBytes: resumeBytes,
        totalBytes: resumeTotal,
        canResume: resumeBytes > 0,
        message: resumeBytes > 0
          ? `检测到已下载 ${formatByteSize(resumeBytes)}，可继续下载 v${release.versionName}。`
          : `发现新版本 v${release.versionName}。`,
        checkedAt: Date.now(),
      });
      return this.getState();
    } catch (error) {
      this.emit({
        phase: 'failed',
        message: error instanceof Error ? error.message : '检查更新失败，请检查网络连接。',
        checkedAt: Date.now(),
      });
      return this.getState();
    }
  }

  startDownload(): Promise<void> {
    if (this.activeJob) return this.activeJob;
    const release = this.state.release;
    if (!release) return Promise.resolve();
    this.pauseRequested = false;
    this.cancelRequested = false;
    const job = this.runDownload(release).finally(() => {
      if (this.activeJob === job) {
        this.activeJob = null;
        this.abortController = null;
      }
    });
    this.activeJob = job;
    return job;
  }

  pauseDownload(): void {
    if (this.state.phase !== 'downloading' || !this.abortController) return;
    this.pauseRequested = true;
    this.abortController.abort();
  }

  cancelDownload(): void {
    const release = this.state.release;
    this.cancelRequested = true;
    this.pauseRequested = false;
    if (this.abortController) {
      this.abortController.abort();
    }
    if (release) {
      const paths = this.pathsFor(release.fileName, release.versionCode);
      this.removePartial(paths);
      this.emit({
        phase: 'available',
        downloadedBytes: 0,
        totalBytes: null,
        filePath: undefined,
        canResume: false,
        message: `已取消下载，可重新下载 v${release.versionName}。`,
      });
    }
  }

  private async runDownload(release: DesktopReleaseInfo, allowRestart = true): Promise<void> {
    const paths = this.pathsFor(release.fileName, release.versionCode);
    mkdirSync(paths.versionDir, { recursive: true });
    const controller = new AbortController();
    this.abortController = controller;

    let meta = this.readPartMeta(paths.metaPath);
    let existingBytes = 0;
    if (
      meta &&
      meta.url === release.downloadUrl &&
      meta.versionCode === release.versionCode &&
      existsSync(paths.partPath)
    ) {
      existingBytes = statSync(paths.partPath).size;
    } else {
      this.removePartial(paths);
      meta = null;
    }

    const reqHeaders: Record<string, string> = { 'accept-encoding': 'identity' };
    if (existingBytes > 0) {
      reqHeaders['range'] = `bytes=${existingBytes}-`;
      const validator = meta?.etag || meta?.lastModified;
      if (validator) reqHeaders['if-range'] = validator;
    }

    this.emit({
      phase: 'downloading',
      downloadedBytes: existingBytes,
      totalBytes: meta?.totalBytes ?? null,
      canResume: false,
      filePath: undefined,
      message: existingBytes > 0 ? '正在断点续传…' : '正在连接下载源…',
    });

    let fileStream: ReturnType<typeof createWriteStream> | null = null;
    let resStream: http.IncomingMessage | null = null;
    try {
      const { res } = await requestWithRedirects(
        release.downloadUrl,
        reqHeaders,
        this.allowInsecureLoopbackTls,
        controller.signal,
        DOWNLOAD_IDLE_TIMEOUT_MS,
      );
      resStream = res;
      const status = res.statusCode ?? 0;

      if (status === 416 && existingBytes > 0) {
        res.resume();
        const contentTotal = parseContentRangeTotal(res.headers['content-range']);
        if (contentTotal !== null && existingBytes === contentTotal) {
          await this.finalizeFile(release, paths, existingBytes);
          return;
        }
        // Range no longer valid: restart cleanly from byte 0 once.
        this.removePartial(paths);
        if (!allowRestart) {
          throw new Error('下载范围失效，请稍后重试。');
        }
        await this.runDownload(release, false);
        return;
      }

      if (status !== 200 && status !== 206) {
        res.resume();
        throw new Error(`下载失败（HTTP ${status}）。`);
      }

      const append = status === 206 && existingBytes > 0;
      let downloaded = append ? existingBytes : 0;
      const contentLen = Number(res.headers['content-length'] ?? '0');
      const totalBytes = status === 206
        ? (parseContentRangeTotal(res.headers['content-range']) ?? (contentLen > 0 ? existingBytes + contentLen : null))
        : (contentLen > 0 ? contentLen : null);

      const newMeta: DownloadPartMeta = {
        url: release.downloadUrl,
        versionName: release.versionName,
        versionCode: release.versionCode,
        fileName: release.fileName,
        ...(typeof res.headers.etag === 'string' ? { etag: res.headers.etag } : {}),
        ...(typeof res.headers['last-modified'] === 'string' ? { lastModified: res.headers['last-modified'] } : {}),
        totalBytes,
      };
      writeFileSync(paths.metaPath, JSON.stringify(newMeta), 'utf8');

      fileStream = createWriteStream(paths.partPath, { flags: append ? 'a' : 'w' });
      let lastReport = 0;

      for await (const chunk of res) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        await new Promise<void>((resolveWrite, rejectWrite) => {
          fileStream!.write(buf, (err) => (err ? rejectWrite(err) : resolveWrite()));
        });
        downloaded += buf.length;
        const now = Date.now();
        if (now - lastReport >= 120 || (totalBytes !== null && downloaded >= totalBytes)) {
          lastReport = now;
          this.emit({
            phase: 'downloading',
            downloadedBytes: downloaded,
            totalBytes,
            message: totalBytes
              ? `正在下载 v${release.versionName}（${Math.min(100, Math.floor((downloaded / totalBytes) * 100))}%）`
              : `正在下载 v${release.versionName}（${formatByteSize(downloaded)}）`,
          });
        }
      }

      await new Promise<void>((resolveEnd, rejectEnd) => {
        fileStream!.end((err?: Error | null) => (err ? rejectEnd(err) : resolveEnd()));
      });
      fileStream = null;

      await this.finalizeFile(release, paths, downloaded);
    } catch (error) {
      if (fileStream) {
        await new Promise<void>((resolveClose) => fileStream!.end(() => resolveClose()));
      }
      if (resStream && !resStream.destroyed) {
        resStream.destroy();
      }
      if (this.cancelRequested) {
        this.removePartial(paths);
        return;
      }
      const saved = existsSync(paths.partPath) ? statSync(paths.partPath).size : 0;
      if (this.pauseRequested) {
        this.emit({
          phase: 'paused',
          downloadedBytes: saved,
          canResume: saved > 0,
          message: `已暂停下载（已保存 ${formatByteSize(saved)}）。`,
        });
        return;
      }
      this.emit({
        phase: 'failed',
        downloadedBytes: saved,
        canResume: saved > 0,
        message: error instanceof Error && error.message === 'NETWORK_TIMEOUT'
          ? '下载连接超时，可点击「继续下载」重试。'
          : error instanceof Error && error.message !== 'ABORTED'
            ? error.message
            : '下载中断，可继续重试。',
      });
    }
  }

  private async finalizeFile(
    release: DesktopReleaseInfo,
    paths: { finalPath: string; partPath: string; metaPath: string },
    downloadedBytes: number,
  ): Promise<void> {
    if (release.sha256) {
      this.emit({
        phase: 'verifying',
        downloadedBytes,
        message: '正在校验安装包 SHA-256…',
      });
      const digest = await computeFileSha256(paths.partPath);
      if (digest !== release.sha256) {
        this.removePartial(paths);
        this.emit({
          phase: 'failed',
          downloadedBytes: 0,
          totalBytes: null,
          canResume: false,
          message: '安装包 SHA-256 校验未通过，已删除损坏文件，请重新下载。',
        });
        return;
      }
    }
    try { rmSync(paths.finalPath, { force: true }); } catch { /* ignore */ }
    renameSync(paths.partPath, paths.finalPath);
    try { rmSync(paths.metaPath, { force: true }); } catch { /* ignore */ }
    this.emit({
      phase: 'ready_to_install',
      filePath: paths.finalPath,
      downloadedBytes,
      totalBytes: downloadedBytes,
      canResume: false,
      message: `新版本 v${release.versionName} 已校验就绪，点击「安装更新」即可启动安装器。`,
    });
  }
}
