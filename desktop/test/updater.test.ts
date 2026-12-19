import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compareVersionNames,
  DesktopUpdater,
  normalizeUpdateFeedUrl,
  parseUpdatePayload,
  type UpdateState,
} from '../src/updater';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolvePromise(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolvePromise, reject) =>
    server.close((err) => (err ? reject(err) : resolvePromise())),
  );
}

test('normalizeUpdateFeedUrl and parseUpdatePayload handle dynamic and static manifests', () => {
  assert.equal(normalizeUpdateFeedUrl(''), '');
  assert.equal(normalizeUpdateFeedUrl('https://updates.example.com/latest.json'), 'https://updates.example.com/latest.json');
  assert.throws(() => normalizeUpdateFeedUrl('http://updates.example.com/latest.json'));
  assert.equal(compareVersionNames('0.2.0', '0.1.9'), 1);
  assert.equal(compareVersionNames('0.1.0', '0.1.0'), 0);

  const dynamic = parseUpdatePayload(
    {
      updateAvailable: true,
      versionName: '0.2.0',
      versionCode: 2,
      notes: 'fix bugs',
      downloadUrl: '/files/Personal-Agent-0.2.0-arm64.dmg',
      sha256: 'a'.repeat(64),
    },
    'https://agent.example.com/download/desktop',
    'darwin-arm64',
    '0.1.0',
    1,
  );
  assert.equal(dynamic?.downloadUrl, 'https://agent.example.com/files/Personal-Agent-0.2.0-arm64.dmg');
  assert.equal(dynamic?.fileName, 'Personal-Agent-0.2.0-arm64.dmg');

  assert.equal(
    parseUpdatePayload({ updateAvailable: false }, 'https://agent.example.com', 'darwin-arm64', '0.1.0', 1),
    null,
  );

  const staticNew = parseUpdatePayload(
    {
      versionName: '0.3.0',
      versionCode: 3,
      releaseDate: '2026-12-25',
      notes: 'new features',
      artifacts: {
        'win32-x64': {
          url: 'https://cdn.example.com/setup.exe',
          fileName: 'Personal Agent Setup 0.3.0.exe',
        },
      },
    },
    'https://cdn.example.com/latest.json',
    'win32-x64',
    '0.1.0',
    1,
  );
  assert.equal(staticNew?.fileName, 'Personal Agent Setup 0.3.0.exe');
  assert.equal(staticNew?.releaseDate, '2026-12-25');

  // Reject insecure remote HTTP download URLs.
  assert.throws(() =>
    parseUpdatePayload(
      {
        updateAvailable: true,
        versionName: '0.2.0',
        versionCode: 2,
        downloadUrl: 'http://evil.example.com/app.dmg',
      },
      'https://agent.example.com/download/desktop',
      'darwin-arm64',
      '0.1.0',
      1,
    ),
  );
});

test('DesktopUpdater supports unavailable 404, pause/resume Range 206, SHA-256 verification, and checksum failure cleanup', async () => {
  const payload = Buffer.alloc(64 * 1024, 'A');
  payload.write('PERSONAL-AGENT-UPDATE-TAIL', payload.length - 32);
  const validHash = sha256(payload);
  let mode: '404' | 'spa-html' | 'valid' | 'bad-sha' = '404';
  let firstRequest = true;
  let sawRange = false;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/download/desktop') {
      if (mode === '404') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === 'spa-html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>SPA</body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          updateAvailable: true,
          versionName: '0.2.0',
          versionCode: mode === 'valid' ? 2 : 3,
          notes: '更新说明测试',
          downloadUrl: `/files/pa-${mode}.dmg`,
          sha256: mode === 'valid' ? validHash : '0'.repeat(64),
        }),
      );
      return;
    }

    if (url.pathname === '/files/pa-valid.dmg' || url.pathname === '/files/pa-bad-sha.dmg') {
      const range = req.headers.range;
      if (mode === 'valid' && firstRequest) {
        firstRequest = false;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(payload.length),
          etag: '"v2"',
        });
        res.write(payload.subarray(0, 16 * 1024));
        setTimeout(() => {
          res.end(payload.subarray(16 * 1024));
        }, 120);
        return;
      }
      if (range && range.startsWith('bytes=')) {
        sawRange = true;
        const start = Number(range.slice(6).split('-')[0]);
        const slice = payload.subarray(start);
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
          'content-length': String(slice.length),
          etag: '"v2"',
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(payload.length),
      });
      res.end(payload);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const origin = await listen(server);
  const updatesDir = mkdtempSync(join(tmpdir(), 'pa-desktop-updates-'));
  const states: UpdateState[] = [];
  try {
    const updater = new DesktopUpdater(updatesDir, '0.1.0', 1, (s) => states.push(s), 'darwin', 'arm64');

    // 404 from server reports unavailable gracefully.
    const unavail = await updater.checkForUpdates({ serverOrigin: origin, allowInsecureLoopbackTls: false });
    assert.equal(unavail.phase, 'unavailable');

    // Nginx SPA fallback (200 text/html) also reports unavailable gracefully.
    mode = 'spa-html';
    const spaUnavail = await updater.checkForUpdates({ serverOrigin: origin, allowInsecureLoopbackTls: false });
    assert.equal(spaUnavail.phase, 'unavailable');

    // Available release + pause mid-stream + Range 206 resume + SHA-256 pass.
    mode = 'valid';
    const avail = await updater.checkForUpdates({ serverOrigin: origin, allowInsecureLoopbackTls: false });
    assert.equal(avail.phase, 'available');

    const dl1 = updater.startDownload();
    await new Promise((r) => setTimeout(r, 35));
    updater.pauseDownload();
    await dl1;
    assert.equal(updater.getState().phase, 'paused');
    assert.equal(updater.getState().canResume, true);
    assert.ok(updater.getState().downloadedBytes > 0);

    await updater.startDownload();
    assert.equal(sawRange, true);
    const ready = updater.getState();
    assert.equal(ready.phase, 'ready_to_install');
    assert.ok(ready.filePath && existsSync(ready.filePath));
    assert.equal(sha256(readFileSync(ready.filePath!)), validHash);

    // Bad SHA-256 deletes corrupted file and reports failed.
    mode = 'bad-sha';
    await updater.checkForUpdates({ serverOrigin: origin, allowInsecureLoopbackTls: false });
    await updater.startDownload();
    const bad = updater.getState();
    assert.equal(bad.phase, 'failed');
    assert.match(bad.message ?? '', /SHA-256/);
    assert.equal(bad.downloadedBytes, 0);
  } finally {
    rmSync(updatesDir, { recursive: true, force: true });
    await close(server);
  }
});
