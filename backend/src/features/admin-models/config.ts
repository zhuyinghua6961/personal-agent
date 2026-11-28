export interface Model {
  id: string;
  upstreamModel: string;
  name: string;
  enabled: boolean;
}

export interface Provider {
  id: string;
  name: string;
  protocol: 'openai-compatible';
  baseUrl: string;
  includeUsage?: boolean;
  models: Model[];
}

export interface StoredProvider extends Provider {
  credentialRef?: string;
}

export interface CredentialBinding {
  providerId: string;
  origin: string;
}

export interface ModelCredentials {
  /** Each write creates a fresh reference. Historical references must stay valid. */
  write(binding: CredentialBinding, apiKey: string): Promise<string>;
  exists(binding: CredentialBinding, reference: string): Promise<boolean>;
}

export interface ModelTestResult {
  ok: boolean;
  latencyMs: number;
  errorCode?: string;
}

export class ModelConfigError extends Error {
  constructor(public readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 502 | 503,
    public readonly code: string, message: string) {
    super(message);
  }
}

export function invalid(): never {
  throw new ModelConfigError(400, 'INVALID_REQUEST', '模型配置或请求字段无效');
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

export function fields(value: unknown, allowed: readonly string[]) {
  const input = object(value);
  if (Object.keys(input).some((key) => !allowed.includes(key))) invalid();
  return input;
}

export function string(value: unknown, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) invalid();
  return value.trim();
}

export function stableId(value: unknown): string {
  const id = string(value, 128);
  if (!/^[a-zA-Z0-9._-]+$/.test(id) || id !== value) invalid();
  return id;
}

export function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) invalid();
  return value;
}

export function versionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)) invalid();
  return value;
}

export function apiKey(value: unknown): string {
  const key = string(value, 8192);
  if (!/^[\x21-\x7e]+$/.test(key) || key !== value) invalid();
  return key;
}

function baseUrl(value: unknown): string {
  let url: URL;
  try {
    url = new URL(string(value, 2048));
  } catch {
    invalid();
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
    url.href.includes('?') || url.href.includes('#')) invalid();
  return url.href.replace(/\/+$/, '');
}

export function binding(provider: Provider): CredentialBinding {
  return { providerId: provider.id, origin: new URL(provider.baseUrl).origin };
}

function model(value: unknown): Model {
  const input = fields(value, ['id', 'name', 'upstreamModel', 'enabled']);
  if (typeof input.enabled !== 'boolean') invalid();
  return { id: stableId(input.id), name: string(input.name), upstreamModel: string(input.upstreamModel),
    enabled: input.enabled };
}

export function parseProviders(value: unknown, fromYaml = false): Provider[] {
  if (!Array.isArray(value) || value.length > 100) invalid();
  const ids = new Set<string>();
  return value.map((entry) => {
    const input = fields(entry, ['id', 'name', 'protocol', 'baseUrl', 'includeUsage', 'models', ...(fromYaml ? ['apiKey'] : [])]);
    const id = stableId(input.id);
    if (ids.has(id) || input.protocol !== 'openai-compatible' ||
      !Array.isArray(input.models) || input.models.length > 200 ||
      (input.includeUsage !== undefined && typeof input.includeUsage !== 'boolean')) invalid();
    ids.add(id);
    const models = input.models.map(model);
    if (new Set(models.map((entry) => entry.id)).size !== models.length) invalid();
    return { id, name: string(input.name), protocol: input.protocol, baseUrl: baseUrl(input.baseUrl), models,
      ...(input.includeUsage !== undefined && { includeUsage: input.includeUsage }) };
  });
}

export function publicProviders(providers: StoredProvider[]) {
  return providers.map(({ id, name, protocol, baseUrl, models, credentialRef, includeUsage }) => ({
    id, name, protocol, baseUrl, models, hasApiKey: Boolean(credentialRef),
    ...(includeUsage !== undefined && { includeUsage }),
  }));
}
