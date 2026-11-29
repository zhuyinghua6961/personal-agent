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
  thinking?: { protocol: 'deepseek' | 'qwen' | 'openai'; modes: string[]; defaultMode?: string; efforts?: string[]; defaultEffort?: string };
}
export interface Provider extends MinimumInput {
  id: string;
  name: string;
  baseUrl: string;
  protocol: 'openai-compatible';
  models: Model[];
  includeUsage?: boolean;
  webTools?: 'deepseek';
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
