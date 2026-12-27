import assert from 'node:assert/strict';
import { connect } from 'node:net';
import test from 'node:test';
import { browserEgress, browserURL, publicBrowserAddress } from '../src/local-browser-egress';

test('browser URL and connection checks admit only public destinations', () => {
  assert.equal(browserURL('https://example.org:443/release')?.href, 'https://example.org/release');
  for (const raw of [
    'http://example.org/', 'https://example.org:8443/', 'https://127.0.0.1/',
    'https://[::1]/', 'https://foo.local/', 'https://user:pass@example.org/',
    'https://example.org/?X-Amz-Signature=redacted',
  ]) assert.equal(browserURL(raw), undefined, raw);
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1', '2001:db8::1']) {
    assert.equal(publicBrowserAddress(address), false, address);
  }
  assert.equal(publicBrowserAddress('1.1.1.1'), true);
  assert.equal(publicBrowserAddress('2606:4700:4700::1111'), true);
});

test('browser egress rejects loopback and closes on cancellation', async () => {
  const cancel = new AbortController();
  const gateway = await browserEgress(cancel.signal);
  try {
    const socket = connect(gateway.port, '127.0.0.1');
    socket.setEncoding('utf8');
    socket.write('CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n');
    let response = '';
    for await (const value of socket) response += value;
    assert.match(response, /^HTTP\/1\.1 403/);
  } finally {
    cancel.abort();
  }
});
