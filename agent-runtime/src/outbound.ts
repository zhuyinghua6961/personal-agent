import { lookup } from 'node:dns';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent } from 'undici';
import { timeouts } from './timeouts.js';

const globalUnicast = ipaddr.IPv6.parse('2000::');

export function isPublicAddress(address: string): boolean {
  const ip = ipaddr.process(address);
  if (ip.range() !== 'unicast') return false;
  return !(ip instanceof ipaddr.IPv6) || ip.match(globalUnicast, 3);
}

export function createOutboundPolicy(
  privateOrigins: readonly string[] = [],
  allowInsecureHttp = process.env.NODE_ENV !== 'production',
) {
  const allowed = new Set(privateOrigins.map((value) => {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && !(allowInsecureHttp && url.protocol === 'http:')) ||
        url.href !== url.origin + '/') {
      throw new Error('Runtime provider allowlist entries must be HTTP(S) origins.');
    }
    return url.origin;
  }));

  const transport = { headersTimeout: 0, bodyTimeout: 0,
    keepAliveTimeout: timeouts.HTTP_IDLE_TIMEOUT_SECONDS, keepAliveMaxTimeout: timeouts.HTTP_IDLE_TIMEOUT_SECONDS };
  const publicAgent = new Agent({
    ...transport,
    connect: {
      timeout: timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS,
      autoSelectFamily: true,
      lookup(hostname, options, callback) {
        lookup(hostname, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, '', 0);
          const permitted = addresses.filter(({ address }) => isPublicAddress(address));
          if (permitted.length === 0) {
            return callback(new Error('Provider has no public address.'), '', 0);
          }
          // The socket uses the checked DNS answers directly.
          if (options.all) return callback(null, permitted);
          callback(null, permitted[0].address, permitted[0].family);
        });
      },
    },
  });
  const privateAgent = new Agent({ ...transport, connect: { timeout: timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS } });

  function validateBaseUrl(value: string): URL {
    const url = new URL(value);
    const privateOrigin = allowed.has(url.origin);
    if ((url.protocol !== 'https:' && !(privateOrigin && url.protocol === 'http:')) ||
        url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
      throw new Error('Provider baseUrl must be an HTTPS API root or an explicitly allowed origin.');
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!privateOrigin && isIP(host) && !isPublicAddress(host)) {
      throw new Error('Provider baseUrl points to a private address.');
    }
    return url;
  }

  function fetchFor(baseUrl: string): typeof fetch {
    const origin = validateBaseUrl(baseUrl).origin;
    const dispatcher = allowed.has(origin) ? privateAgent : publicAgent;
    return async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== origin) throw new Error('Provider request changed origin.');
      const options = { ...init, redirect: 'manual' as const, dispatcher };
      const response = await fetch(input, options);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Provider redirect rejected.');
      }
      return response;
    };
  }

  return { validateBaseUrl, fetchFor };
}

export type OutboundPolicy = ReturnType<typeof createOutboundPolicy>;
