interface MinimumInput {
  minimumInputTokens?: number;
  minimumInputScope?: 'all' | 'non-system' | 'upstream';
}

export interface Model extends MinimumInput {
  billingPrice?: BillingPrice;
  id: string;
  name: string;
  upstreamModel: string;
  enabled: boolean;
  contextWindow?: number;
  outputReserve?: number;
  defaultOutputReserve?: number;
  tokenizer?: 'o200k_base' | 'cl100k_base' | 'utf8';
  webTools?: boolean;
  webThinking?: boolean;
  chatEnabled?: boolean;
  vision?: boolean;
  visionPriority?: number;
  ocrPriority?: number;
  intentPriority?: number;
  embedding?: boolean;
  rerank?: boolean;
  asr?: boolean;
  reasoning?: { efforts: string[] };
  reasoningEfforts?: string[];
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
export interface ConfigState { billingCurrency: string; syncedPrices?: { active: Record<string, SyncedPrice>; draft: Record<string, SyncedPrice> }; activeVersionId: string; activeConfig: { providers: Provider[] }; draft: Draft }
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

export const usageFormats = {
  uncached: '普通输入和输出', 'cache-read': '含缓存读取', 'cache-read-write': '含缓存读取和写入',
} as const;
export const priceFields = { input: '普通输入', cacheRead: '缓存读取', cacheWrite: '缓存写入', output: '输出' } as const;
export const priceKeys = ['input', 'cacheRead', 'cacheWrite', 'output'] as const;
export type PriceKey = typeof priceKeys[number];
export type UsageFormat = keyof typeof usageFormats;
export type BillingPrice = Record<PriceKey, string> & { currency: string; usageFormat: UsageFormat };
export function usesPrice(key: PriceKey, format: UsageFormat) {
  return key === 'cacheRead' ? format !== 'uncached' : key === 'cacheWrite' ? format === 'cache-read-write' : true;
}

export type CatalogPriceSource = { providerId: string; modelId: string };
export type CatalogPriceOption = CatalogPriceSource & { price: BillingPrice };

export interface SyncedPrice {
  choiceId?: string;
  options?: CatalogPriceOption[];
  selectedSource?: CatalogPriceSource;
  modelId: string;
  name: string;
  upstreamModel: string;
  draftOnly?: boolean;
  source?: CatalogPriceSource;
  price: BillingPrice | null;
  failure?: string;
  changed: boolean;
  syncedAt: string;
}

export const priceSyncFailures: Record<string, string> = {
  CATALOG_MODEL_MISSING: '目录未匹配',
  CATALOG_MODEL_AMBIGUOUS: '目录有多个匹配',
  CATALOG_SOURCE_MISSING: '所选目录条目已下架',
  PRICE_MISSING: '目录缺少完整报价',
  COMPLEX_PRICE: '目录报价规则暂不支持',
  PRICE_OUT_OF_RANGE: '报价超出支持范围',
  METERING_UNSUPPORTED: '供应商未启用最终用量',
  CATALOG_UNAVAILABLE: '无法读取 models.dev 目录',
  INTERRUPTED: '同步中断',
};

export function displayRate(price: BillingPrice | null | undefined, key: PriceKey) {
  if (!price || !usesPrice(key, price.usageFormat)) return '—';
  return price.currency === 'CNY' ? '¥' + price[key] : price.currency + ' ' + price[key];
}
