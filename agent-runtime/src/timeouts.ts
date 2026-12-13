import { readFileSync } from 'node:fs';

const defaults = readFileSync(new URL('../../backend-go/internal/timeouts/defaults.env', import.meta.url), 'utf8');
const maxSeconds = 2_147_483;
export const deadlineHeader = 'X-Internal-Deadline-Ms';

type TimeoutKey =
  | 'TURN_TIMEOUT_SECONDS' | 'LLM_CALL_TIMEOUT_SECONDS' | 'AUX_LLM_CALL_TIMEOUT_SECONDS'
  | 'STANDARD_STAGE_TIMEOUT_SECONDS' | 'RECOGNITION_TIMEOUT_SECONDS' | 'TABLE_WORKER_JOB_TIMEOUT_SECONDS'
  | 'FILE_IO_TIMEOUT_SECONDS' | 'HTTP_IDLE_TIMEOUT_SECONDS' | 'SERVICE_TIMEOUT_GRACE_SECONDS' | 'SERVICE_CONTROL_TIMEOUT_SECONDS';

export function loadTimeouts(env = process.env): Record<TimeoutKey, number> {
  const values = Object.fromEntries(defaults.trim().split('\n')
    .filter((line) => !line.startsWith('#')).map((line) => {
      const match = /^([A-Z_]+)=\$\{\1-([0-9]+)\}$/.exec(line);
      if (!match) throw new Error('Invalid shared timeout default.');
      const [, key, fallback] = match;
      const value = env[key] ?? fallback;
      const seconds = Number(value);
      if (!/^[0-9]+$/.test(value) || !Number.isInteger(seconds) || seconds < 1 || seconds > maxSeconds) {
        throw new Error(`${key} must be an integer from 1 to ${maxSeconds} seconds`);
      }
      return [key, seconds * 1000];
    }));
  return values as Record<TimeoutKey, number>;
}

export const timeouts = loadTimeouts();

export function httpServerOptions(settings = timeouts) {
  const { SERVICE_CONTROL_TIMEOUT_SECONDS: control, FILE_IO_TIMEOUT_SECONDS: fileIO, HTTP_IDLE_TIMEOUT_SECONDS: idle } = settings;
  return {
    headersTimeout: Math.min(control, fileIO),
    requestTimeout: fileIO,
    keepAliveTimeout: idle,
    connectionsCheckingInterval: control,
  };
}

export function deadlineSignal(deadline: number | undefined, limit: number) {
  const remaining = deadline === undefined ? limit : Math.min(limit, deadline - Date.now());
  if (remaining <= 0) return AbortSignal.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
  return AbortSignal.timeout(remaining);
}
