import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { bodyLimit } from 'hono/body-limit';
import type { Context } from 'hono';
import type { Pool } from 'pg';
import { parse } from 'yaml';
import { requireRole } from '../../auth.js';
import { AppError } from '../../errors.js';
import type { BackendEnv, RegisterRoutes } from '../../routes.js';
import { writeAdminAuditEvent } from '../admin-accounts/index.js';
import { apiKey, fields, invalid, ModelConfigError, parseProviders, revision, stableId, string, versionId } from './config.js';
import { loadCredentialWriter } from './credentials.js';
import { createModelConfigRuntimeClient } from './runtime-client.js';
import { createModelConfigService } from './service.js';
import { listVersions, readActiveModelConfigVersionId, readVersion } from './store.js';

const root = '/model-config';
const owner = requireRole('owner');
const digest = (value: string) => createHash('sha256').update(value).digest();
const bearer = /^[A-Za-z0-9._~+/-]+=*$/;
const setup = new WeakMap<Pool, Promise<ReturnType<typeof createModelConfigService>>>();

function enabled(env: NodeJS.ProcessEnv) {
  return Boolean(env.MODEL_CONFIG_YAML_PATH || env.MODEL_CONFIG_READ_TOKEN);
}

function settings(env: NodeJS.ProcessEnv) {
  const { MODEL_CONFIG_READ_TOKEN: readToken, RUNTIME_SERVICE_TOKEN: runtimeToken, LLM_RUNTIME_URL: runtimeUrl,
    MODEL_CONFIG_BOOTSTRAP_ACTOR_ID: bootstrapActor, MODEL_CONFIG_YAML_PATH: path } = env;
  if (!readToken || !runtimeToken || !bearer.test(readToken) || !bearer.test(runtimeToken) ||
    readToken === runtimeToken || !runtimeUrl) throw new Error('Configure distinct model configuration read and Runtime service credentials.');
  const url = new URL(runtimeUrl);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.href !== url.origin + '/' || url.username || url.password ||
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:' && env.NODE_ENV !== 'production'))) {
    throw new Error('Invalid LLM Runtime service origin.');
  }
  return { readToken, runtimeToken, runtimeUrl, bootstrapActor, path };
}

async function ready(db: Pool, env: NodeJS.ProcessEnv) {
  let pending = setup.get(db);
  if (!pending) {
    pending = (async () => {
      const { runtimeUrl, runtimeToken, path, bootstrapActor } = settings(env);
      const service = createModelConfigService({ db, credentials: await loadCredentialWriter(env),
        ...createModelConfigRuntimeClient(runtimeUrl, runtimeToken), audit: writeAdminAuditEvent });
      if (!await readActiveModelConfigVersionId(db)) {
        if (!path || !bootstrapActor) {
          throw new ModelConfigError(503, 'MODEL_CONFIG_UNINITIALIZED', '请配置初始模型 YAML 和初始化操作者');
        }
        await service.initialize(async () => {
          try {
            return parse(await readFile(path, 'utf8'), { maxAliasCount: 0, prettyErrors: false });
          } catch {
            throw new ModelConfigError(503, 'MODEL_CONFIG_UNINITIALIZED', '读取初始模型 YAML 失败');
          }
        }, env, bootstrapActor);
      }
      return service;
    })();
    setup.set(db, pending);
    void pending.catch(() => setup.delete(db));
  }
  return pending;
}

export async function getActiveConfigVersionId(db: Pool, env = process.env): Promise<string | null> {
  if (!enabled(env)) return null;
  await handle(() => ready(db, env));
  const active = await readActiveModelConfigVersionId(db);
  if (!active) throw new AppError(503, 'MODEL_CONFIG_UNINITIALIZED', '模型配置尚未初始化');
  return active;
}

async function handle<T>(action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ModelConfigError) throw new AppError(error.status, error.code, error.message);
    throw error;
  }
}

async function payload(c: Context<BackendEnv>, keys: string[]) {
  if (c.req.header('Content-Type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') invalid();
  return fields(await c.req.json().catch(() => undefined), keys);
}

const actor = (c: Context<BackendEnv>) => ({ actorId: c.get('account').id, requestId: c.get('requestId') });
const limitBody = bodyLimit({ maxSize: 1024 * 1024, onError: () => {
  throw new AppError(413, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制');
} });

export function createModelConfigRegistrar(env: NodeJS.ProcessEnv = process.env): RegisterRoutes {
  return ({ admin, internal, db }) => {
    if (!enabled(env)) return;
    const readToken = digest(settings(env).readToken);
    admin.use(root, async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
    admin.use(`${root}/*`, async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
    admin.get(root, (c) => handle(async () => c.json(await (await ready(db, env)).state())));
    admin.get(`${root}/versions`, (c) => handle(async () => {
      const cursor = c.req.query('cursor') ?? null;
      const count = c.req.query('limit') ?? '20';
      if (!/^[1-9]\d{0,2}$/.test(count) || Number(count) > 100 ||
        (cursor !== null && (!/^[1-9]\d{0,18}$/.test(cursor) || BigInt(cursor) > 9_223_372_036_854_775_807n))) invalid();
      await ready(db, env);
      return c.json(await listVersions(db, cursor, Number(count)));
    }));
    admin.put(`${root}/draft`, owner, limitBody, (c) => handle(async () => {
      const body = await payload(c, ['revision', 'providers']);
      const input = { revision: revision(body.revision), providers: parseProviders(body.providers) };
      return c.json(await (await ready(db, env)).saveDraft(input.revision, input.providers));
    }));
    admin.put(`${root}/draft/providers/:id/credential`, owner, limitBody, (c) => handle(async () => {
      const body = await payload(c, ['revision', 'apiKey']);
      const input = { revision: revision(body.revision), id: stableId(c.req.param('id')), apiKey: apiKey(body.apiKey) };
      return c.json(await (await ready(db, env)).setCredential(actor(c), input.revision, input.id, input.apiKey));
    }));
    admin.post(`${root}/draft/tests`, owner, limitBody, (c) => handle(async () => {
      const body = await payload(c, ['revision', 'modelId']);
      const id = string(body.modelId, 257);
      if (!/^[A-Za-z0-9._-]{1,128}\/[A-Za-z0-9._-]{1,128}$/.test(id)) invalid();
      const wanted = revision(body.revision);
      return c.json(await (await ready(db, env)).test(actor(c), wanted, id, c.req.raw.signal));
    }));
    admin.post(`${root}/publish`, owner, limitBody, (c) => handle(async () => {
      const body = await payload(c, ['revision', 'expectedActiveVersionId', 'reason']);
      const args = [revision(body.revision), versionId(body.expectedActiveVersionId), string(body.reason, 500)] as const;
      return c.json(await (await ready(db, env)).publish(actor(c), ...args), 201);
    }));
    admin.post(`${root}/rollback`, owner, limitBody, (c) => handle(async () => {
      const body = await payload(c, ['targetVersionId', 'expectedActiveVersionId', 'reason']);
      const args = [versionId(body.targetVersionId), versionId(body.expectedActiveVersionId), string(body.reason, 500)] as const;
      const { versionId: published } = await (await ready(db, env)).rollback(actor(c), ...args);
      return c.json({ versionId: published }, 201);
    }));
    internal.get(`${root}/versions/:id`, (c) => handle(async () => {
      c.header('Cache-Control', 'no-store');
      const token = c.req.header('Authorization')?.match(/^Bearer +([^ ]+)$/i)?.[1];
      if (!token || !timingSafeEqual(readToken, digest(token))) {
        throw new AppError(401, 'UNAUTHENTICATED', '服务身份验证失败');
      }
      const { versionId: id, providers } = await readVersion(db, versionId(c.req.param('id')));
      return c.json({ versionId: id, providers });
    }));
  };
}

export const registerRoutes = createModelConfigRegistrar();
