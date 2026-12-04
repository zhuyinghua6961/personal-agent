// Imported by the local auth-test Runtime only. Keep normal provider traffic on its existing transport.
const upstreamFetch = globalThis.fetch;
const fixturePort = Number(process.env.LOCAL_MOCK_PORT);
if (process.env.NODE_ENV !== 'development' || !Number.isInteger(fixturePort) || fixturePort < 1024 || fixturePort > 65535) {
  throw new Error('Built-in tool fixture requires a loopback mock provider.');
}

globalThis.fetch = (input, init) => {
  const official = new URL(input instanceof Request ? input.url : input);
  if (official.origin !== 'https://api.deepseek.com' || !/^\/v1\/tools\/(ocr|search|fetch|asr)$/.test(official.pathname)) {
    return upstreamFetch(input, init);
  }
  const { dispatcher: _dispatcher, ...options } = init ?? {};
  return upstreamFetch('http://127.0.0.1:' + fixturePort + official.pathname, options);
};
