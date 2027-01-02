import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LocalBrowserSnapshotImage } from '../../frontend/user/src/desktopLocal/contract';

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const MAX_SINGLE_SCREENSHOT_BYTES = 8 * 1024 * 1024;

export class LocalBrowserScreenshotStore {
  constructor(
    private readonly baseDir: string,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
  ) {}

  save(sessionId: string, snapshotId: string, bytes: Uint8Array): boolean {
    if (!UUID_PATTERN.test(sessionId) || !UUID_PATTERN.test(snapshotId)) return false;
    if (!bytes.byteLength || bytes.byteLength > MAX_SINGLE_SCREENSHOT_BYTES) return false;
    const sessionDir = join(this.baseDir, sessionId.toLowerCase());
    const filePath = join(sessionDir, `${snapshotId.toLowerCase()}.jpg`);
    try {
      mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
      writeFileSync(filePath, bytes, { mode: 0o600 });
      this.evictIfNeeded(filePath);
      return true;
    } catch {
      return false;
    }
  }

  read(sessionId: string, snapshotId: string): LocalBrowserSnapshotImage | null {
    if (!UUID_PATTERN.test(sessionId) || !UUID_PATTERN.test(snapshotId)) return null;
    const filePath = join(this.baseDir, sessionId.toLowerCase(), `${snapshotId.toLowerCase()}.jpg`);
    if (!existsSync(filePath)) return null;
    try {
      const buf = readFileSync(filePath);
      if (!buf.byteLength) return null;
      return {
        mime: 'image/jpeg',
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      };
    } catch {
      return null;
    }
  }

  deleteSession(sessionId: string): void {
    if (!UUID_PATTERN.test(sessionId)) return;
    try {
      rmSync(join(this.baseDir, sessionId.toLowerCase()), { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }

  private evictIfNeeded(protectedPath: string): void {
    if (!existsSync(this.baseDir)) return;
    const entries: { path: string; size: number; mtimeMs: number; dir: string }[] = [];
    let total = 0;
    let sessions: string[];
    try {
      sessions = readdirSync(this.baseDir);
    } catch {
      return;
    }
    for (const dirName of sessions) {
      if (!UUID_PATTERN.test(dirName)) continue;
      const dir = join(this.baseDir, dirName);
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      for (const fileName of files) {
        if (!fileName.endsWith('.jpg')) continue;
        const fullPath = join(dir, fileName);
        try {
          const stat = statSync(fullPath);
          if (!stat.isFile()) continue;
          total += stat.size;
          entries.push({ path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs, dir });
        } catch {
          // Skip vanishing file.
        }
      }
    }
    if (total <= this.maxBytes) return;

    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const touchedDirs = new Set<string>();
    for (const entry of entries) {
      if (total <= this.maxBytes) break;
      if (entry.path === protectedPath) continue;
      try {
        unlinkSync(entry.path);
        total -= entry.size;
        touchedDirs.add(entry.dir);
      } catch {
        // Ignore deletion failure.
      }
    }
    for (const dir of touchedDirs) {
      try {
        if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore.
      }
    }
  }
}
