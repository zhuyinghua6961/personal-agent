import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';

const [port, cacheDir] = process.argv.slice(2);
const { createServer } = await import(pathToFileURL(resolve('node_modules/vite/dist/node/index.js')).href);
const { LOCAL_TLS_CERT, LOCAL_TLS_KEY, LOCAL_UI_HOST, LOCAL_TLS_ORIGIN } = process.env;
const https = LOCAL_TLS_CERT && LOCAL_TLS_KEY ? {
  cert: await readFile(LOCAL_TLS_CERT), key: await readFile(LOCAL_TLS_KEY),
} : undefined;
const server = await createServer({
  configLoader: 'runner',
  cacheDir,
  plugins: https ? [{
    name: 'local-https-proxy-headers',
    configureServer(vite) {
      vite.middlewares.use((req, _res, next) => {
        req.headers['x-forwarded-proto'] = 'https';
        req.headers['x-real-ip'] = req.socket.remoteAddress;
        next();
      });
    },
  }] : [],
  server: { host: LOCAL_UI_HOST || '127.0.0.1', port: Number(port), strictPort: true, https, origin: LOCAL_TLS_ORIGIN },
});
await server.listen();
server.printUrls();
const close = () => server.close().then(() => process.exit());
process.once('SIGTERM', close);
process.once('SIGINT', close);
