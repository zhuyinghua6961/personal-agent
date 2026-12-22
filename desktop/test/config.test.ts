import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clampWindowBounds,
  effectiveAllowInsecureTls,
  isAppOrigin,
  isAppUrl,
  isLoopbackHost,
  loadConfig,
  normalizeServerOrigin,
  sanitizeExternalUrl,
  saveConfig,
} from '../src/config';

test('isAppUrl and isAppOrigin match custom app:// scheme where Node URL.origin is "null"', () => {
  assert.equal(new URL('app://personal-agent/').origin, 'null');
  assert.equal(isAppUrl(new URL('app://personal-agent/')), true);
  assert.equal(isAppUrl(new URL('app://personal-agent/__desktop/setup')), true);
  assert.equal(isAppUrl(new URL('app://evil-host/')), false);
  assert.equal(isAppUrl(new URL('app://user@personal-agent/')), false);
  assert.equal(isAppUrl(new URL('https://personal-agent/')), false);
  assert.equal(isAppUrl(new URL('app://personal-agent:1234/')), false);
  assert.equal(isAppOrigin('app://personal-agent'), true);
  assert.equal(isAppOrigin('app://personal-agent/'), true);
  assert.equal(isAppOrigin('null'), false);
  assert.equal(isAppOrigin(''), false);
  assert.equal(isAppOrigin('https://example.com'), false);
});

test('normalizeServerOrigin allows https remote and http/https loopback only', () => {
  assert.deepEqual(normalizeServerOrigin('https://agent.example.com/'), {
    origin: 'https://agent.example.com',
    hostname: 'agent.example.com',
    isLoopback: false,
  });
  assert.equal(normalizeServerOrigin('http://127.0.0.1:16481').origin, 'http://127.0.0.1:16481');
  assert.equal(normalizeServerOrigin('https://localhost:16481').isLoopback, true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('example.com'), false);

  assert.throws(() => normalizeServerOrigin('http://agent.example.com'));
  assert.throws(() => normalizeServerOrigin('https://user:pass@agent.example.com'));
  assert.throws(() => normalizeServerOrigin('https://agent.example.com/subpath'));
  assert.throws(() => normalizeServerOrigin('https://agent.example.com?a=1'));
  assert.throws(() => normalizeServerOrigin('ftp://agent.example.com'));
  assert.throws(() => normalizeServerOrigin(''));
});

test('effectiveAllowInsecureTls only enables for loopback https', () => {
  assert.equal(effectiveAllowInsecureTls('https://127.0.0.1:16481', true), true);
  assert.equal(effectiveAllowInsecureTls('https://localhost:8443', true), true);
  assert.equal(effectiveAllowInsecureTls('https://[::1]:8443', true), true);
  assert.equal(effectiveAllowInsecureTls('http://127.0.0.1:16481', true), false);
  assert.equal(effectiveAllowInsecureTls('https://agent.example.com', true), false);
  assert.equal(effectiveAllowInsecureTls('https://127.0.0.1:16481', false), false);
});

test('sanitizeExternalUrl only permits http and https', () => {
  assert.equal(sanitizeExternalUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(sanitizeExternalUrl('http://localhost:3000/'), 'http://localhost:3000/');
  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeExternalUrl('file:///etc/passwd'), null);
  assert.equal(sanitizeExternalUrl('data:text/html,hi'), null);
});

test('clampWindowBounds keeps window inside visible displays', () => {
  const displays = [{ x: 0, y: 0, width: 1440, height: 900 }];
  assert.deepEqual(clampWindowBounds({ x: 100, y: 80, width: 1200, height: 800, maximized: false }, displays), {
    x: 100,
    y: 80,
    width: 1200,
    height: 800,
    maximized: false,
  });
  // Off-screen saved window (external monitor unplugged) drops coordinates and clamps dimensions.
  assert.deepEqual(clampWindowBounds({ x: 3000, y: 200, width: 1600, height: 1000, maximized: true }, displays), {
    width: 1440,
    height: 900,
    maximized: true,
  });
});

test('loadConfig and saveConfig persist safely and drop invalid origin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-desktop-cfg-'));
  try {
    const file = join(dir, 'config.json');
    saveConfig(file, {
      localMode: true,
      serverOrigin: 'https://agent.example.com/',
      allowInsecureLoopbackTls: true,
      windowBounds: { x: 10, y: 20, width: 1000, height: 700 },
    });
    const loaded = loadConfig(file);
    assert.equal(loaded.serverOrigin, 'https://agent.example.com');
    assert.equal(loaded.localMode, true);
    // Remote host must never retain insecure TLS flag.
    assert.equal(loaded.allowInsecureLoopbackTls, false);
    assert.deepEqual(loaded.windowBounds, { x: 10, y: 20, width: 1000, height: 700 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
