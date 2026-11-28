import { setTimeout as delay } from 'node:timers/promises';

export { ok as assert } from 'node:assert/strict';

export async function until(label, check, { timeout = 15_000, signal } = {}) {
  const end = Date.now() + timeout;
  let lastError;
  do {
    signal?.throwIfAborted();
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await delay(150, undefined, { signal });
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`, { cause: lastError });
}
