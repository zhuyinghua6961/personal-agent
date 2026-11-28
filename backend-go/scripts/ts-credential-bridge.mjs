#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

try {
  const { operation, providerId, origin, apiKey, reference } = JSON.parse(readFileSync(0, 'utf8'));
  const store = (await import(pathToFileURL(process.env.MODEL_CONFIG_SECRET_MODULE).href)).default;
  const binding = { providerId, origin };
  let result;
  if (operation === 'write') {
    result = { reference: await store.write(binding, apiKey) };
  } else if (operation === 'exists') {
    result = { exists: await store.exists(binding, reference) };
  } else if (operation === 'resolve') {
    result = { apiKey: await store.resolve(binding, reference) };
  } else {
    throw new Error('Unknown operation');
  }
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
