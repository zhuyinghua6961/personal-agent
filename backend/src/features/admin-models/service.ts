import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction as transaction } from '../../db.js';
import type { AuditEventInput } from '../admin-accounts/audit.js';
import { apiKey, binding, invalid, ModelConfigError, object, parseProviders, publicProviders } from './config.js';
import type { ModelCredentials, ModelTestResult, Provider, StoredProvider } from './config.js';
import { publishVersion, readActiveModelConfigVersionId, readDraft, readState, readVersion, replaceDraft } from './store.js';

interface Actor {
  actorId: string;
  requestId: string;
}

export interface ModelConfigDependencies {
  db: Pool;
  credentials: ModelCredentials;
  validateProvider(provider: Provider): Promise<void>;
  testModel(provider: StoredProvider, modelId: string, requestId: string, signal: AbortSignal): Promise<ModelTestResult>;
  audit(tx: PoolClient, event: AuditEventInput): Promise<unknown>;
}

function verifyRevision(actual: number, expected: number) {
  if (actual !== expected) throw new ModelConfigError(409, 'REVISION_CONFLICT', '模型配置已更新，请重新加载');
}

async function verifyActive(tx: PoolClient, expected: string) {
  const current = await readActiveModelConfigVersionId(tx);
  if (current !== expected) throw new ModelConfigError(409, 'REVISION_CONFLICT', '当前版本已更新，请重新加载');
  return current;
}

function missingCredential(): never {
  throw new ModelConfigError(400, 'MODEL_CREDENTIAL_REQUIRED', '启用的供应商需要有效的 API Key');
}

function credentialUnavailable(): never {
  throw new ModelConfigError(502, 'MODEL_CREDENTIAL_UNAVAILABLE', '密钥存储暂时不可用');
}

export function createModelConfigService(deps: ModelConfigDependencies) {
  const { db, credentials, audit } = deps;

  async function validatePolicy(provider: Provider) {
    try {
      await deps.validateProvider(provider);
    } catch (error) {
      if (error instanceof ModelConfigError) throw error;
      throw new ModelConfigError(400, 'MODEL_PROVIDER_URL_REJECTED', '供应商地址不符合出站访问策略');
    }
  }

  async function validateVersion(providers: StoredProvider[]) {
    parseProviders(providers.map(({ credentialRef: _, ...provider }) => provider));
    for (const provider of providers) {
      const enabled = provider.models.some((model) => model.enabled);
      if (enabled) await validatePolicy(provider);
      if (!provider.credentialRef) {
        if (enabled) missingCredential();
        continue;
      }
      if (!enabled) continue;
      const exists = await credentials.exists(binding(provider), provider.credentialRef).catch(credentialUnavailable);
      if (!exists) missingCredential();
    }
  }

  async function writeCredential(provider: Provider, key: string) {
    const reference = await credentials.write(binding(provider), key).catch(credentialUnavailable);
    if (!reference || typeof reference !== 'string') credentialUnavailable();
    return reference;
  }

  return {
    async initialize(loadYaml: () => Promise<unknown>, env: NodeJS.ProcessEnv, actorId: string) {
      return transaction(db, async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock($1)', [1_927_461_002]);
        const active = await readActiveModelConfigVersionId(tx);
        if (active) return active;
        const document = object(await loadYaml());
        const raw = document.providers;
        const providers = parseProviders(raw, true) as StoredProvider[];
        if (!Array.isArray(raw)) throw new Error('Invalid initial model configuration');
        const keys = raw.map((entry) => {
          const configured = object(entry).apiKey;
          if (configured === undefined) return undefined;
          const value = apiKey(configured);
          const variable = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
          if (!variable && value.startsWith('${')) invalid();
          return variable ? apiKey(env[variable[1]]) : value;
        });
        for (const [index, provider] of providers.entries()) {
          const key = keys[index];
          if (key !== undefined || provider.models.some((model) => model.enabled)) await validatePolicy(provider);
          if (key !== undefined) provider.credentialRef = await writeCredential(provider, key);
        }
        await validateVersion(providers);
        await tx.query('INSERT INTO model_config_draft (revision, providers) VALUES (1, $1)', [JSON.stringify(providers)]);
        const id = randomUUID();
        const reason = 'YAML 初始化';
        await publishVersion(tx, { id, providers, actorId, reason });
        await audit(tx, { actorId, requestId: randomUUID(), action: 'model_config.publish', targetId: id,
          result: 'success', changes: { versionId: id, previousVersionId: null }, reason });
        return id;
      });
    },

    async state() {
      const state = await readState(db);
      return { activeVersionId: state.activeVersionId, activeConfig: { providers: publicProviders(state.activeProviders) },
        draft: { revision: state.revision, providers: publicProviders(state.providers) } };
    },

    async saveDraft(expectedRevision: number, updates: Provider[]) {
      return transaction(db, async (tx) => {
        const draft = await readDraft(tx, true);
        verifyRevision(draft.revision, expectedRevision);
        const providers = updates.map((provider): StoredProvider => {
          const previous = draft.providers.find((item) => item.id === provider.id);
          const reference = previous && binding(previous).origin === binding(provider).origin && previous.credentialRef;
          return reference ? { ...provider, credentialRef: reference } : provider;
        });
        const saved = await replaceDraft(tx, providers);
        return { revision: saved.revision, providers: publicProviders(saved.providers) };
      });
    },

    async setCredential(actor: Actor, expectedRevision: number, providerId: string, key: string) {
      const event = { ...actor, action: 'model_config.credential_update' as const, targetId: providerId };
      try {
        return await transaction(db, async (tx) => {
          const draft = await readDraft(tx, true);
          verifyRevision(draft.revision, expectedRevision);
          const provider = draft.providers.find((entry) => entry.id === providerId);
          if (!provider) throw new ModelConfigError(404, 'MODEL_PROVIDER_NOT_FOUND', '供应商不存在');
          await validatePolicy(provider);
          provider.credentialRef = await writeCredential(provider, key);
          const saved = await replaceDraft(tx, draft.providers);
          await audit(tx, { ...event, result: 'success', changes: { providerId, hasApiKey: true } });
          return { revision: saved.revision, hasApiKey: true };
        });
      } catch (error) {
        if (error instanceof ModelConfigError) {
          await transaction(db, (tx) => audit(tx, { ...event, result: 'failure',
            changes: { providerId, errorCode: error.code } }));
        }
        throw error;
      }
    },

    async test(actor: Actor, expectedRevision: number, modelId: string, signal: AbortSignal) {
      const draft = await readDraft(db);
      verifyRevision(draft.revision, expectedRevision);
      const [providerId, id] = modelId.split('/');
      const provider = draft.providers.find((entry) => entry.id === providerId);
      if (!provider || !provider.models.some((model) => model.id === id && model.enabled)) {
        throw new ModelConfigError(404, 'MODEL_NOT_FOUND', '模型不可用');
      }
      const startedAt = performance.now();
      let result: ModelTestResult;
      try {
        if (!provider.credentialRef) missingCredential();
        result = await deps.testModel({ ...provider, models: provider.models.filter((model) => model.id === id) },
          modelId, actor.requestId, signal);
      } catch (error) {
        result = { ok: false, latencyMs: Math.round(performance.now() - startedAt),
          errorCode: error instanceof ModelConfigError ? error.code : 'UPSTREAM_ERROR' };
      }
      await transaction(db, (tx) => audit(tx, { ...actor, action: 'model_config.test', targetId: modelId,
        result: result.ok ? 'success' : 'failure',
        changes: { providerId, modelId, latencyMs: result.latencyMs, ...(result.errorCode && { errorCode: result.errorCode }) } }));
      return result;
    },

    async publish(actor: Actor, expectedRevision: number, expectedActiveVersionId: string, reason: string) {
      return transaction(db, async (tx) => {
        const draft = await readDraft(tx, true);
        verifyRevision(draft.revision, expectedRevision);
        const previousVersionId = await verifyActive(tx, expectedActiveVersionId);
        await validateVersion(draft.providers);
        const id = randomUUID();
        const version = await publishVersion(tx, { id, providers: draft.providers, actorId: actor.actorId, reason });
        await audit(tx, { ...actor, action: 'model_config.publish', targetId: id, result: 'success',
          changes: { versionId: id, previousVersionId }, reason });
        return version;
      });
    },

    async rollback(actor: Actor, targetVersionId: string, expectedActiveVersionId: string, reason: string) {
      return transaction(db, async (tx) => {
        await readDraft(tx, true);
        const previousVersionId = await verifyActive(tx, expectedActiveVersionId);
        const target = await readVersion(tx, targetVersionId);
        await validateVersion(target.providers);
        const id = randomUUID();
        const version = await publishVersion(tx, { id, providers: target.providers, actorId: actor.actorId,
          reason, rollbackOf: targetVersionId });
        await audit(tx, { ...actor, action: 'model_config.rollback', targetId: id, result: 'success',
          changes: { versionId: id, previousVersionId, targetVersionId }, reason });
        return version;
      });
    },
  };
}
