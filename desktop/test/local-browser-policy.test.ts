import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyInteractiveHost,
  classifyInteractiveUrl,
  isLoopbackHost,
  normalizeInteractiveAddress,
  shouldBlockInteractiveRequest,
} from '../src/local-browser-policy';

test('classifyInteractiveHost distinguishes public, loopback, private, and blocked hosts', () => {
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('app.localhost'), true);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('192.168.1.10'), false);

  assert.equal(classifyInteractiveHost('docs.github.com'), 'public');
  assert.equal(classifyInteractiveHost('localhost'), 'loopback');
  assert.equal(classifyInteractiveHost('127.0.0.1'), 'loopback');
  assert.equal(classifyInteractiveHost('192.168.1.10'), 'private');
  assert.equal(classifyInteractiveHost('10.0.0.5'), 'private');
  assert.equal(classifyInteractiveHost('172.16.0.9'), 'private');
  assert.equal(classifyInteractiveHost('wiki.internal'), 'private');
  assert.equal(classifyInteractiveHost('printer.local'), 'private');
  assert.equal(classifyInteractiveHost('gitlab-corp'), 'private');
  assert.equal(classifyInteractiveHost('hidden.onion'), 'blocked');
  assert.equal(classifyInteractiveHost('bad.invalid'), 'blocked');
});

test('normalizeInteractiveAddress adds sensible schemes and blocks unsafe protocols/credentials', () => {
  const pub = normalizeInteractiveAddress('docs.example.com/guide');
  assert.equal(pub.ok, true);
  if (pub.ok) {
    assert.equal(pub.url.href, 'https://docs.example.com/guide');
    assert.equal(pub.zone, 'public');
  }

  const local = normalizeInteractiveAddress('localhost:5173/preview');
  assert.equal(local.ok, true);
  if (local.ok) {
    assert.equal(local.url.href, 'http://localhost:5173/preview');
    assert.equal(local.zone, 'loopback');
  }

  const lan = normalizeInteractiveAddress('192.168.1.20:8080/admin');
  assert.equal(lan.ok, true);
  if (lan.ok) {
    assert.equal(lan.url.href, 'http://192.168.1.20:8080/admin');
    assert.equal(lan.zone, 'private');
    assert.equal(lan.origin, 'http://192.168.1.20:8080');
  }

  assert.equal(classifyInteractiveUrl('file:///etc/passwd').ok, false);
  assert.equal(classifyInteractiveUrl('javascript:alert(1)').ok, false);
  assert.equal(classifyInteractiveUrl('https://user:pass@example.com/').ok, false);
  assert.equal(normalizeInteractiveAddress('not a valid url').ok, false);
});

test('shouldBlockInteractiveRequest enforces strict cross-origin SSRF firewall', () => {
  const approved = new Set(['http://192.168.1.20:8080']);

  // Public main page CANNOT reach loopback or private targets (including approved LAN origins!)
  assert.equal(shouldBlockInteractiveRequest('public', 'https://cdn.example.com/app.js', approved, 'script'), false);
  assert.equal(shouldBlockInteractiveRequest('public', 'http://localhost:3000/api', approved, 'xhr'), true);
  assert.equal(shouldBlockInteractiveRequest('public', 'ws://127.0.0.1:5173/', approved, 'webSocket'), true);
  assert.equal(shouldBlockInteractiveRequest('public', 'http://192.168.1.20:8080/secret', approved, 'xhr'), true);
  assert.equal(shouldBlockInteractiveRequest('public', 'http://wiki.internal/data', approved, 'image'), true);

  // Loopback main page CAN reach other loopback ports (e.g. Vite HMR + local API) and public CDNs, NOT unapproved LAN
  assert.equal(shouldBlockInteractiveRequest('loopback', 'http://localhost:3000/v1/health', approved, 'xhr'), false);
  assert.equal(shouldBlockInteractiveRequest('loopback', 'ws://127.0.0.1:5173/', approved, 'webSocket'), false);
  assert.equal(shouldBlockInteractiveRequest('loopback', 'https://fonts.googleapis.com/css', approved, 'stylesheet'), false);
  assert.equal(shouldBlockInteractiveRequest('loopback', 'http://192.168.1.99/admin', approved, 'xhr'), true);

  // Private main page CAN reach its approved origin & public assets, NOT unapproved private origins or loopback
  assert.equal(shouldBlockInteractiveRequest('private', 'http://192.168.1.20:8080/api/items', approved, 'xhr'), false);
  assert.equal(shouldBlockInteractiveRequest('private', 'ws://192.168.1.20:8080/ws', approved, 'webSocket'), false);
  assert.equal(shouldBlockInteractiveRequest('private', 'http://192.168.1.99:8080/api', approved, 'xhr'), true);
  assert.equal(shouldBlockInteractiveRequest('private', 'http://localhost:3000/api', approved, 'xhr'), true);

  // data:/blob: allowed for subresources, blocked for mainFrame
  assert.equal(shouldBlockInteractiveRequest('public', 'data:image/png;base64,AAA', approved, 'image'), false);
  assert.equal(shouldBlockInteractiveRequest('public', 'data:text/html,<h1>x</h1>', approved, 'mainFrame'), true);
  assert.equal(shouldBlockInteractiveRequest('public', 'file:///etc/hosts', approved, 'subFrame'), true);
});
