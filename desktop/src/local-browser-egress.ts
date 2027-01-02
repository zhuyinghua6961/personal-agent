import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { BlockList, connect, isIP } from 'node:net';
import type { Duplex } from 'node:stream';

const privateAddresses = new BlockList();
for (const [prefix, length] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) privateAddresses.addSubnet(prefix, length, 'ipv4');
for (const [prefix, length] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  privateAddresses.addSubnet(prefix, length, 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function publicBrowserAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !privateAddresses.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6');
}

export function publicHostname(host: string): boolean {
  const labels = host.replace(/\.$/, '').split('.');
  return labels.length > 1 && host.length < 254 && isIP(host.replace(/\.$/, '')) === 0 &&
    labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    !['localhost', 'local', 'internal', 'lan', 'onion', 'invalid', 'test'].includes(labels.at(-1)!);
}

export function browserURL(raw: string): URL | undefined {
  if (raw.length > 8192 || /[\\\s]/u.test(raw)) return;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !publicHostname(url.hostname)) return;
    for (const key of url.searchParams.keys()) {
      if (/^(key|code|auth|jwt|sig|password|session(id)?|api_?key)$|token|signature|credential|^x-(amz|goog)-/i.test(key)) return;
    }
    return url;
  } catch {
    return;
  }
}

const maxConnections = 32;
const maxTunnelBytes = 24 * 1024 * 1024;

export async function browserEgress(signal: AbortSignal) {
  signal.throwIfAborted();
  const sockets = new Set<Duplex>();
  const blockedHosts = new Set<string>();
  let bytes = 0;
  let limited = false;
  let closed = false;
  const server = createServer((_request, response) => {
    response.writeHead(403).end();
  });
  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', close);
    for (const socket of sockets) socket.destroy();
    server.close();
  }
  function track(socket: Duplex) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  }
  function count(value: Buffer) {
    bytes += value.length;
    if (bytes > maxTunnelBytes) {
      limited = true;
      close();
    }
  }
  server.maxConnections = maxConnections;
  server.on('connection', track);
  server.on('connect', (request, downstream, head: Buffer) => {
    void (async () => {
      const authority = request.url?.toLowerCase() ?? '';
      const host = authority.slice(0, -4);
      if (!authority.endsWith(':443') || !publicHostname(host)) {
        downstream.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      // Connect to the checked address. The hostname is used by Chromium for TLS.
      const addresses = await lookup(host, { all: true });
      if (closed || downstream.destroyed) return;
      if (!addresses.length || addresses.some(({ address }) => !publicBrowserAddress(address))) {
        blockedHosts.add(host);
        downstream.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const address = addresses.find(({ family }) => family === 4) ?? addresses[0];
      const upstream = connect({ host: address.address, port: 443, family: address.family });
      track(upstream);
      upstream.once('close', () => downstream.destroy());
      downstream.once('close', () => upstream.destroy());
      upstream.once('connect', () => {
        count(head);
        if (closed) return;
        downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        downstream.on('data', count).pipe(upstream);
        upstream.on('data', count).pipe(downstream);
      });
    })().catch(() => downstream.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', close);
  const endpoint = server.address();
  if (signal.aborted || typeof endpoint !== 'object' || endpoint === null) {
    close();
    throw signal.reason ?? new Error('Unable to start the browser proxy');
  }
  signal.addEventListener('abort', close, { once: true });
  return {
    port: endpoint.port,
    close,
    blocked: (host: string) => blockedHosts.has(host.replace(/\.$/, '')) || blockedHosts.has(host),
    limited: () => limited,
  };
}
