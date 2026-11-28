import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [port, cacheDir] = process.argv.slice(2);
const { createServer } = await import(pathToFileURL(resolve('node_modules/vite/dist/node/index.js')).href);
const server = await createServer({
  configLoader: 'runner',
  cacheDir,
  server: { host: '127.0.0.1', port: Number(port), strictPort: true },
});
await server.listen();
server.printUrls();
const close = () => server.close().then(() => process.exit());
process.once('SIGTERM', close);
process.once('SIGINT', close);
