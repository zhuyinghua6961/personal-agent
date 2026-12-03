interface MinimumInput {
  minimumInputTokens?: number;
  minimumInputScope?: 'all' | 'non-system' | 'upstream';
}

export interface Model extends MinimumInput {
  id: string;
  name: string;
  upstreamModel: string;
  enabled: boolean;
  contextWindow?: number;
  outputReserve?: number;
  tokenizer?: 'o200k_base' | 'cl100k_base' | 'utf8';
  webTools?: boolean;
  webThinking?: boolean;
  chatEnabled?: boolean;
  ocrPriority?: number;
  intentPriority?: number;
  embedding?: boolean;
  rerank?: boolean;
  asr?: boolean;
  thinking?: { protocol: 'deepseek' | 'qwen' | 'openai'; modes: string[]; defaultMode?: string; efforts?: string[]; defaultEffort?: string; summary?: boolean };
}
export interface Provider extends MinimumInput {
  id: string;
  name: string;
  baseUrl: string;
  protocol: 'openai-compatible' | 'openai-responses';
  models: Model[];
  includeUsage?: boolean;
  webTools?: 'deepseek' | 'openai';
  enabled?: boolean;
  hasApiKey: boolean;
}
export interface Draft { revision: number; providers: Provider[] }
export interface ConfigState { activeVersionId: string; activeConfig: { providers: Provider[] }; draft: Draft }
export interface Version {
  versionId: string;
  publishedAt: string;
  publishedBy: string;
  reason: string;
  rollbackOf: string | null;
}
export interface TestResult { ok: boolean; latencyMs: number; errorCode?: string }
export const root = '/v1/admin/model-config';
export const stableIdPattern = '[A-Za-z0-9._\\-]+';

export interface CatalogModel {
  providerId: string;
  upstreamModel: string;
  name: string;
}

export function modelKey({ providerId, upstreamModel }: CatalogModel) {
  return providerId + '/' + upstreamModel;
}

export function providerOrigin(baseUrl: string) {
  try {
    const url = new URL(baseUrl);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      !url.href.includes('?') && !url.href.includes('#') ? url.origin : '';
  } catch {
    return '';
  }
}
