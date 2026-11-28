import type { Pool, PoolClient } from 'pg';
import type { StoredProvider } from './config.js';
import { ModelConfigError } from './config.js';

export interface Draft {
  revision: number;
  providers: StoredProvider[];
}

export interface VersionSummary {
  versionId: string;
  publishedAt: Date;
  publishedBy: string;
  reason: string;
  rollbackOf: string | null;
}

interface Version extends VersionSummary {
  providers: StoredProvider[];
  sequence: string;
}

const versionColumns = `id AS "versionId", published_at AS "publishedAt", published_by AS "publishedBy",
  reason, rollback_of AS "rollbackOf"`;

export async function readActiveModelConfigVersionId(db: Pick<Pool, 'query'>): Promise<string | null> {
  const result = await db.query<{ versionId: string }>(
    'SELECT version_id AS "versionId" FROM model_config_active WHERE singleton',
  );
  return result.rows[0]?.versionId ?? null;
}

export async function readState(db: Pool) {
  const { rows: [state] } = await db.query<Draft & { activeVersionId: string; activeProviders: StoredProvider[] }>(`
    SELECT d.revision, d.providers, a.version_id AS "activeVersionId", v.providers AS "activeProviders"
    FROM model_config_draft d CROSS JOIN model_config_active a JOIN model_config_versions v ON v.id = a.version_id
  `);
  if (!state) throw new ModelConfigError(503, 'MODEL_CONFIG_UNINITIALIZED', '模型配置尚未初始化');
  return state;
}

export async function readDraft(db: Pool | PoolClient, lock = false): Promise<Draft> {
  const { rows: [draft] } = await db.query<Draft>(
    `SELECT revision, providers FROM model_config_draft WHERE singleton ${lock ? 'FOR UPDATE' : ''}`,
  );
  if (!draft) throw new ModelConfigError(503, 'MODEL_CONFIG_UNINITIALIZED', '模型配置尚未初始化');
  return draft;
}

export async function replaceDraft(tx: PoolClient, providers: StoredProvider[]): Promise<Draft> {
  const { rows: [draft] } = await tx.query<Draft>(`
    UPDATE model_config_draft SET revision = revision + 1, providers = $1 WHERE singleton
    RETURNING revision, providers
  `, [JSON.stringify(providers)]);
  return draft;
}

export async function readVersion(db: Pool | PoolClient, id: string): Promise<Version> {
  const { rows: [version] } = await db.query<Version>(`
    SELECT ${versionColumns}, providers, sequence FROM model_config_versions WHERE id = $1
  `, [id]);
  if (!version) throw new ModelConfigError(404, 'MODEL_CONFIG_VERSION_NOT_FOUND', '模型配置版本不存在');
  return version;
}

export async function listVersions(db: Pool, cursor: string | null, limit: number) {
  const { rows } = await db.query<VersionSummary & { sequence: string }>(`
    SELECT ${versionColumns}, sequence FROM model_config_versions
    WHERE ($1::bigint IS NULL OR sequence < $1) ORDER BY sequence DESC LIMIT $2
  `, [cursor, limit + 1]);
  const items: VersionSummary[] = rows.slice(0, limit).map(({ sequence: _, ...summary }) => summary);
  return { items, nextCursor: rows.length > limit ? rows[limit - 1].sequence : null };
}

export async function publishVersion(tx: PoolClient, input: {
  id: string; providers: StoredProvider[]; actorId: string; reason: string; rollbackOf?: string;
}) {
  const { rows: [version] } = await tx.query<Pick<VersionSummary, 'versionId' | 'publishedAt'>>(`
    INSERT INTO model_config_versions (id, providers, published_by, reason, rollback_of)
    VALUES ($1, $2, $3, $4, $5) RETURNING id AS "versionId", published_at AS "publishedAt"
  `, [input.id, JSON.stringify(input.providers), input.actorId, input.reason, input.rollbackOf ?? null]);
  await tx.query(`
    INSERT INTO model_config_active (version_id) VALUES ($1)
    ON CONFLICT (singleton) DO UPDATE SET version_id = EXCLUDED.version_id
  `, [input.id]);
  return version;
}
