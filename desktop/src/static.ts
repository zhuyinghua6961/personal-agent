import { readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pfb': 'application/octet-stream',
  '.bcmap': 'application/octet-stream',
  '.icc': 'application/vnd.iccprofile',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

export interface StaticFileResult {
  status: number;
  contentType: string;
  cacheControl: string;
  body: Buffer;
}

export function resolveSafeFile(rootDir: string, relativePath: string): string | null {
  const root = resolve(rootDir);
  const candidate = resolve(root, '.' + (relativePath.startsWith('/') ? relativePath : '/' + relativePath));
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    return null;
  }
  return candidate;
}

function readRegularFile(filePath: string): Buffer | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return null;
    return readFileSync(filePath);
  } catch {
    return null;
  }
}

export function serveStaticAsset(rootDir: string, rawPathname: string, allowSpaFallback: boolean): StaticFileResult {
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    return { status: 400, contentType: 'text/plain; charset=utf-8', cacheControl: 'no-store', body: Buffer.from('Bad path') };
  }
  if (pathname.includes('\0')) {
    return { status: 400, contentType: 'text/plain; charset=utf-8', cacheControl: 'no-store', body: Buffer.from('Bad path') };
  }

  let mapped = pathname;
  if (allowSpaFallback) {
    if (mapped === '/' || mapped === '') mapped = '/index.html';
    else if (mapped === '/s') mapped = '/share.html';
  }

  const filePath = resolveSafeFile(rootDir, mapped);
  if (!filePath) {
    return { status: 403, contentType: 'text/plain; charset=utf-8', cacheControl: 'no-store', body: Buffer.from('Forbidden') };
  }

  const content = readRegularFile(filePath);
  if (content) {
    const ext = extname(filePath).toLowerCase();
    const isHtml = ext === '.html';
    const isImmutable = !isHtml && mapped.startsWith('/assets/') && !mapped.endsWith('theme-start.js');
    return {
      status: 200,
      contentType: MIME_TYPES[ext] ?? 'application/octet-stream',
      cacheControl: isImmutable ? 'public, max-age=3600' : 'no-store',
      body: content,
    };
  }

  if (allowSpaFallback && !extname(mapped)) {
    const indexPath = resolveSafeFile(rootDir, '/index.html');
    const indexBody = indexPath ? readRegularFile(indexPath) : null;
    if (indexBody) {
      return {
        status: 200,
        contentType: 'text/html; charset=utf-8',
        cacheControl: 'no-store',
        body: indexBody,
      };
    }
  }

  return { status: 404, contentType: 'text/plain; charset=utf-8', cacheControl: 'no-store', body: Buffer.from('Not found') };
}
