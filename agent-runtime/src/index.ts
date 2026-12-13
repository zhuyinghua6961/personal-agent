import { serve } from '@hono/node-server';
import { createRuntimeApp } from './app.js';
import { loadYamlCatalog } from './config.js';
import { modelConfigRuntimeOptions } from './features/model-config/index.js';
import { createOutboundPolicy } from './outbound.js';
import { timeouts } from './timeouts.js';
import { redisPromptResolver } from './prompts.js';

function integer(value: string | undefined, fallback: number, max: number): number {
  const result = Number(value ?? fallback);
  if (!Number.isInteger(result) || result < 1 || result > max) {
    throw new Error('RUNTIME_PORT must be an integer from 1 to 65535.');
  }
  return result;
}

async function main() {
  const path = process.env.RUNTIME_CONFIG_PATH;
  const serviceToken = process.env.RUNTIME_SERVICE_TOKEN;
  if (!serviceToken) throw new Error('Set RUNTIME_SERVICE_TOKEN.');
  const outbound = createOutboundPolicy(
    process.env.RUNTIME_PRIVATE_PROVIDER_ORIGINS?.split(',').map((origin) => origin.trim()).filter(Boolean),
  );
  const versioned = await modelConfigRuntimeOptions();
  if (!path && !versioned.resolveConfigVersion) throw new Error('Set RUNTIME_CONFIG_PATH to the provider YAML path.');
  const app = createRuntimeApp({
    ...versioned,
    serviceToken,
    outbound,
    resolvePrompts: process.env.REDIS_URL ? redisPromptResolver(process.env.REDIS_URL) : undefined,
    yamlCatalog: path ? await loadYamlCatalog(path, outbound) : new Map(),
    log: (entry) => console.info(JSON.stringify(entry)),
  });
  const server = serve({
    serverOptions: { headersTimeout: timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS,
      keepAliveTimeout: timeouts.HTTP_IDLE_TIMEOUT_SECONDS, requestTimeout: timeouts.FILE_IO_TIMEOUT_SECONDS,
      connectionsCheckingInterval: timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS },
    fetch: app.fetch,
    hostname: process.env.RUNTIME_HOST ?? '127.0.0.1',
    port: integer(process.env.RUNTIME_PORT, 3001, 65_535),
  }, ({ address, port }) => console.info(`Runtime listening on ${address}:${port}`));
  const stop = () => {
    server.close();
    if ('closeAllConnections' in server) {
      setTimeout(() => server.closeAllConnections(), timeouts.SERVICE_CONTROL_TIMEOUT_SECONDS).unref();
    }
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Runtime startup failed.');
  process.exitCode = 1;
});
