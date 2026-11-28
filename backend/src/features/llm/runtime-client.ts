import { AppError } from '../../errors.js';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  modelId: string;
  messages: ChatMessage[];
}

export interface ModelSummary {
  id: string;
  name: string;
  providerId: string;
  providerName: string;
}

export interface RuntimeCall {
  requestId: string;
  signal: AbortSignal;
  configVersionId?: string | null;
}

interface RuntimeClientOptions {
  baseUrl: string;
  serviceToken: string;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
}

const apiErrors = {
  INVALID_REQUEST: [400, '请求格式无效'],
  MODEL_NOT_FOUND: [404, '模型不可用'],
  PAYLOAD_TOO_LARGE: [413, '请求体超过大小限制'],
  UPSTREAM_ERROR: [502, '模型暂时不可用'],
  UPSTREAM_TIMEOUT: [504, '模型调用超时'],
} as const;

export function llmError(code: keyof typeof apiErrors) {
  const [status, message] = apiErrors[code];
  return new AppError(status, code, message);
}

async function runtimeError(response: Response) {
  if (response.status === 404) {
    const payload = await response.json().catch(() => null);
    if (payload?.error?.code === 'MODEL_NOT_FOUND') return llmError('MODEL_NOT_FOUND');
  } else {
    void response.body?.cancel().catch(() => {});
  }
  if (response.status === 504) return llmError('UPSTREAM_TIMEOUT');
  return llmError('UPSTREAM_ERROR');
}

export interface RuntimeClient {
  listModels(call: RuntimeCall): Promise<{ models: ModelSummary[] }>;
  streamChat(request: ChatRequest, call: RuntimeCall): Promise<ReadableStream<Uint8Array>>;
}

export function createRuntimeClient({
  baseUrl, serviceToken, timeoutMs = 130_000, allowLoopbackHttp = process.env.NODE_ENV !== 'production',
}: RuntimeClientOptions): RuntimeClient {
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(serviceToken)) {
    throw new Error('RUNTIME_SERVICE_TOKEN must be a non-empty Bearer token.');
  }
  const base = new URL(baseUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if ((base.protocol !== 'https:' && !(allowLoopbackHttp && local && base.protocol === 'http:')) ||
      base.username || base.password || base.href !== base.origin + '/') {
    throw new Error('LLM_RUNTIME_URL must be an HTTPS origin or a local HTTP origin.');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('Invalid LLM_RUNTIME_TIMEOUT_MS.');
  }

  async function callRuntime<T>(
    url: URL,
    call: RuntimeCall,
    parse: (response: Response) => Promise<T>,
    payload?: unknown,
  ): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException('Runtime timed out', 'TimeoutError')), timeoutMs);
    timer.unref();
    const signal = AbortSignal.any([call.signal, deadline.signal]);
    try {
      const headers = {
        Authorization: `Bearer ${serviceToken}`,
        'X-Request-Id': call.requestId,
      };
      const response = await fetch(url, {
        method: payload === undefined ? 'GET' : 'POST',
        redirect: 'manual',
        headers: payload === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        signal,
      });
      if (response.status !== 200) throw await runtimeError(response);
      return await parse(response);
    } catch (error) {
      if (deadline.signal.aborted) throw llmError('UPSTREAM_TIMEOUT');
      call.signal.throwIfAborted();
      if (error instanceof AppError) throw error;
      throw llmError('UPSTREAM_ERROR');
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    listModels(call) {
      const url = new URL('/internal/v1/models', base);
      if (call.configVersionId != null) url.searchParams.set('configVersionId', call.configVersionId);
      return callRuntime(url, call, async (response) => {
        const data = await response.json();
        if (!Array.isArray(data?.models)) throw llmError('UPSTREAM_ERROR');
        const models = data.models.map((entry: Partial<ModelSummary> | null): ModelSummary => {
          const { id, name, providerId, providerName } = entry ?? {};
          if (typeof id !== 'string' || typeof name !== 'string' ||
              typeof providerId !== 'string' || typeof providerName !== 'string') {
            throw llmError('UPSTREAM_ERROR');
          }
          return { id, name, providerId, providerName };
        });
        return { models };
      });
    },
    streamChat({ modelId, messages }, call) {
      const url = new URL('/internal/v1/llm/stream', base);
      return callRuntime(url, call, async (response) => {
        const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        if (!response.body || type !== 'text/event-stream') {
          void response.body?.cancel().catch(() => {});
          throw llmError('UPSTREAM_ERROR');
        }
        return response.body;
      }, { modelId, messages, configVersionId: call.configVersionId ?? undefined });
    },
  };
}

export function createRuntimeClientFromEnv(env: NodeJS.ProcessEnv = process.env): RuntimeClient | undefined {
  const { LLM_RUNTIME_URL, RUNTIME_SERVICE_TOKEN, LLM_RUNTIME_TIMEOUT_MS } = env;
  if (!LLM_RUNTIME_URL && !RUNTIME_SERVICE_TOKEN) return undefined;
  if (!LLM_RUNTIME_URL || !RUNTIME_SERVICE_TOKEN) {
    throw new Error('Set LLM_RUNTIME_URL and RUNTIME_SERVICE_TOKEN together.');
  }
  return createRuntimeClient({
    baseUrl: LLM_RUNTIME_URL,
    serviceToken: RUNTIME_SERVICE_TOKEN,
    timeoutMs: LLM_RUNTIME_TIMEOUT_MS === undefined ? undefined : Number(LLM_RUNTIME_TIMEOUT_MS),
    allowLoopbackHttp: env.NODE_ENV !== 'production',
  });
}
