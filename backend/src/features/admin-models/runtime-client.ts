import { ModelConfigError } from './config.js';
import type { ModelTestResult, Provider, StoredProvider } from './config.js';

export function createModelConfigRuntimeClient(baseUrl: string, token: string) {
  function call(path: string, body: object, signal: AbortSignal, requestId?: string) {
    return fetch(new URL(`/internal/v1/model-config/${path}`, baseUrl), {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        ...(requestId && { 'X-Request-Id': requestId }) },
      body: JSON.stringify(body),
      signal,
    });
  }

  function unavailable() {
    return new ModelConfigError(502, 'UPSTREAM_ERROR', '模型服务暂时不可用');
  }

  return {
    async validateProvider(provider: Provider) {
      const response = await call('validate', { baseUrl: provider.baseUrl }, AbortSignal.timeout(5_000)).catch(() => {
        throw unavailable();
      });
      if (response.status === 400) {
        throw new ModelConfigError(400, 'MODEL_PROVIDER_URL_REJECTED', '供应商地址不符合出站访问策略');
      }
      if (response.status !== 204) throw unavailable();
    },
    async testModel(provider: StoredProvider, modelId: string, requestId: string, caller: AbortSignal): Promise<ModelTestResult> {
      const started = performance.now();
      const deadline = AbortSignal.timeout(15_000);
      try {
        const response = await call('tests', { provider, modelId }, AbortSignal.any([caller, deadline]), requestId);
        if (!response.ok) throw unavailable();
        const result = await response.json();
        if (typeof result?.ok !== 'boolean' || !Number.isInteger(result.latencyMs) || result.latencyMs < 0) throw unavailable();
        if (result.ok) return { ok: true, latencyMs: result.latencyMs };
        const errorCode = ['UPSTREAM_TIMEOUT', 'MODEL_CREDENTIAL_REQUIRED', 'MODEL_PROVIDER_URL_REJECTED'].includes(result.errorCode)
          ? result.errorCode : 'UPSTREAM_ERROR';
        return { ok: false, latencyMs: result.latencyMs, errorCode };
      } catch {
        return { ok: false, latencyMs: Math.round(performance.now() - started),
          errorCode: deadline.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR' };
      }
    },
  };
}
