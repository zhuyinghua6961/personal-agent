import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db.js';
import { AppError } from '../../errors.js';
import {
  MAX_RUNTIME_BODY_BYTES, runtimeBody,
  type ConversationSummary, type GenerationError, type HistoryMessage, type QueuedTurn,
  type TurnEvent, type TurnIds, type TurnInput, type TurnStatus,
} from './contracts.js';

type MessageRow = HistoryMessage & { id: string; turnId: string; modelId: string; status: TurnStatus };
type ConversationRow = Omit<ConversationSummary, 'updatedAt'> & { updatedAt: Date };
type Cursor = { lastEventId: string; retainedThrough: string };
type AccountEvent = { id: string; event: string; data: object };

const idsSql = 'id AS "turnId", user_message_id AS "userMessageId", assistant_message_id AS "assistantMessageId"';
const summarySql = 'id, title, updated_at AS "updatedAt"';

const summarize = ({ updatedAt, ...conversation }: ConversationRow): ConversationSummary => ({
  ...conversation, updatedAt: updatedAt.toISOString(),
});

const turnEvent = ({ conversationId, turnId, assistantMessageId }: QueuedTurn): TurnEvent => ({
  conversationId, turnId, assistantMessageId,
});

export type PrepareTurn = (modelId: string, requestId: string) => Promise<string | null>;

export class ConversationStore {
  constructor(private readonly pool: Pool, private readonly retainedEvents = 10_000) {
    if (!Number.isSafeInteger(retainedEvents) || retainedEvents < 1) throw new RangeError('Invalid event retention');
  }

  private async transaction<T>(run: (tx: PoolClient) => Promise<T>, snapshot = false): Promise<T> {
    return withTransaction(this.pool, async (tx) => {
      if (snapshot) await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return run(tx);
    });
  }

  private async appendEvent(tx: PoolClient, accountId: string, event: string, data: object) {
    // The cursor row stays locked until commit, so an earlier event cannot appear after a later one.
    const { rows: [cursor] } = await tx.query<Cursor>(`
      INSERT INTO conversation_event_cursors (account_id, last_event_id, retained_through)
      VALUES ($1, 1, 0)
      ON CONFLICT (account_id) DO UPDATE
      SET last_event_id = conversation_event_cursors.last_event_id + 1,
          retained_through = GREATEST(conversation_event_cursors.retained_through,
                                     conversation_event_cursors.last_event_id + 1 - $2::bigint)
      RETURNING last_event_id::text AS "lastEventId", retained_through::text AS "retainedThrough"
    `, [accountId, this.retainedEvents]);
    await tx.query(`
      INSERT INTO conversation_account_events (account_id, id, event_type, payload) VALUES ($1, $2, $3, $4)
    `, [accountId, cursor.lastEventId, event, JSON.stringify(data)]);
    if (cursor.retainedThrough !== '0') {
      await tx.query('DELETE FROM conversation_account_events WHERE account_id = $1 AND id <= $2', [
        accountId, cursor.retainedThrough,
      ]);
    }
  }

  private async cursor(tx: PoolClient, accountId: string): Promise<Cursor> {
    const { rows } = await tx.query<Cursor>(`
      SELECT last_event_id::text AS "lastEventId", retained_through::text AS "retainedThrough"
      FROM conversation_event_cursors WHERE account_id = $1
    `, [accountId]);
    return rows[0] ?? { lastEventId: '0', retainedThrough: '0' };
  }

  private async ownedConversation(tx: PoolClient, accountId: string, id: string, lock = false) {
    const { rows } = await tx.query<ConversationRow>(`
      SELECT ${summarySql} FROM conversations WHERE id = $1 AND account_id = $2 ${lock ? 'FOR UPDATE' : ''}
    `, [id, accountId]);
    if (rows[0]) return summarize(rows[0]);
    throw new AppError(404, 'CONVERSATION_NOT_FOUND', 'Conversation not found');
  }

  create(accountId: string, title: string) {
    return this.transaction(async (tx) => {
      const { rows: [row] } = await tx.query<ConversationRow>(`
        INSERT INTO conversations (id, account_id, title) VALUES ($1, $2, $3) RETURNING ${summarySql}
      `, [randomUUID(), accountId, title]);
      const conversation = summarize(row);
      await this.appendEvent(tx, accountId, 'conversation.created', { conversation });
      return { id: conversation.id, title: conversation.title };
    });
  }

  list(accountId: string) {
    return this.transaction(async (tx) => {
      const { rows } = await tx.query<ConversationRow>(`
        SELECT ${summarySql} FROM conversations WHERE account_id = $1 ORDER BY updated_at DESC, id
      `, [accountId]);
      const { lastEventId } = await this.cursor(tx, accountId);
      return { conversations: rows.map(summarize), lastEventId };
    }, true);
  }

  detail(accountId: string, id: string) {
    return this.transaction(async (tx) => {
      const conversation = await this.ownedConversation(tx, accountId, id);
      const { rows } = await tx.query<MessageRow>(`
        SELECT m.id, m.turn_id AS "turnId", m.role, m.content, t.model_id AS "modelId", t.status
        FROM conversation_messages m JOIN conversation_turns t ON t.id = m.turn_id
        WHERE m.conversation_id = $1 ORDER BY m.position
      `, [id]);
      const messages = rows.map(({ id, turnId, role, content, modelId, status }) => ({
        id, turnId, role, content, ...(role === 'assistant' ? { modelId, status } : {}),
      }));
      const { lastEventId } = await this.cursor(tx, accountId);
      return { conversation, messages, lastEventId };
    }, true);
  }

  private async checkSubmission(tx: PoolClient, conversationId: string, key: string, input: TurnInput) {
    const { rows: [existing] } = await tx.query<TurnIds & TurnInput>(`
        SELECT t.id AS "turnId", t.user_message_id AS "userMessageId", t.assistant_message_id AS "assistantMessageId",
               t.model_id AS "modelId", m.content
        FROM conversation_turns t JOIN conversation_messages m ON m.id = t.user_message_id
        WHERE t.conversation_id = $1 AND t.idempotency_key = $2
    `, [conversationId, key]);
    if (existing) {
      const { modelId, content, ...ids } = existing;
      if (modelId === input.modelId && content === input.content) return ids;
      throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key was used with different input');
    }
    const active = await tx.query(`
        SELECT 1 FROM conversation_turns WHERE conversation_id = $1 AND status IN ('queued', 'generating')
    `, [conversationId]);
    if (active.rowCount) throw new AppError(409, 'TURN_IN_PROGRESS', 'A turn is already in progress');
  }

  async enqueue(
    accountId: string, conversationId: string, key: string, input: TurnInput,
    requestId: string, prepareTurn: PrepareTurn,
  ) {
    const retry = await this.transaction(async (tx) => {
      await this.ownedConversation(tx, accountId, conversationId);
      return this.checkSubmission(tx, conversationId, key, input);
    }, true);
    if (retry) return retry;

    // Runtime may call this backend to resolve the pinned version. Release the DB client before calling it.
    const preparation = await prepareTurn(input.modelId, requestId).then(
      (versionId) => ({ versionId }), (error: unknown) => ({ error }),
    );
    return this.transaction(async (tx) => {
      await this.ownedConversation(tx, accountId, conversationId, true);
      const existing = await this.checkSubmission(tx, conversationId, key, input);
      if (existing) return existing;
      if ('error' in preparation) throw preparation.error;
      const configVersionId = preparation.versionId;
      const messages: HistoryMessage[] = [{ role: 'user', content: input.content }];
      if (Buffer.byteLength(runtimeBody({ ...input, configVersionId }, messages)) > MAX_RUNTIME_BODY_BYTES) {
        throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
      }
      const ids = { turnId: randomUUID(), userMessageId: randomUUID(), assistantMessageId: randomUUID() };
      await tx.query(`
        INSERT INTO conversation_turns (
          id, conversation_id, idempotency_key, user_message_id, assistant_message_id,
          model_id, config_version_id, request_id, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued')
      `, [ids.turnId, conversationId, key, ids.userMessageId, ids.assistantMessageId,
        input.modelId, configVersionId, requestId]);
      await tx.query(`
        INSERT INTO conversation_messages (id, conversation_id, turn_id, role, content)
        VALUES ($1, $2, $3, 'user', $4), ($5, $2, $3, 'assistant', '')
      `, [ids.userMessageId, conversationId, ids.turnId, input.content, ids.assistantMessageId]);
      const updatedAt = await this.touch(tx, conversationId);
      await this.appendEvent(tx, accountId, 'turn.queued', { conversationId, ...ids, ...input, updatedAt });
      return ids;
    });
  }

  private async touch(tx: PoolClient, conversationId: string) {
    const { rows: [row] } = await tx.query<{ updatedAt: Date }>(`
      UPDATE conversations SET updated_at = clock_timestamp() WHERE id = $1 RETURNING updated_at AS "updatedAt"
    `, [conversationId]);
    return row.updatedAt.toISOString();
  }

  eventPage(accountId: string, after: string) {
    return this.transaction(async (tx) => {
      const { lastEventId, retainedThrough } = await this.cursor(tx, accountId);
      if (BigInt(after) < BigInt(retainedThrough)) {
        throw new AppError(410, 'CURSOR_EXPIRED', 'Event cursor has expired');
      }
      if (BigInt(after) > BigInt(lastEventId)) {
        throw new AppError(400, 'INVALID_REQUEST', 'Event cursor is ahead of this account');
      }
      const { rows } = await tx.query<AccountEvent>(`
        SELECT id::text, event_type AS event, payload AS data FROM conversation_account_events
        WHERE account_id = $1 AND id > $2 ORDER BY conversation_account_events.id LIMIT 100
      `, [accountId, after]);
      return rows;
    }, true);
  }

  claim(leaseMs: number): Promise<{ recovered: true } | { turn: QueuedTurn } | null> {
    return this.transaction(async (tx) => {
      const expired = await this.nextTurn(tx, true);
      if (expired) {
        await this.finishLocked(tx, expired, { code: 'GENERATION_INTERRUPTED', message: 'Generation was interrupted' });
        return { recovered: true } as const;
      }
      const turn = await this.nextTurn(tx, false);
      if (!turn) return null;
      await tx.query(`
        UPDATE conversation_turns SET status = 'generating',
          lease_expires_at = clock_timestamp() + ($2::double precision * interval '1 millisecond') WHERE id = $1
      `, [turn.turnId, leaseMs]);
      await this.appendEvent(tx, turn.accountId, 'turn.started', turnEvent(turn));
      return { turn } as const;
    });
  }

  private async nextTurn(tx: PoolClient, expired: boolean): Promise<QueuedTurn | undefined> {
    const { rows } = await tx.query<QueuedTurn>(`
      SELECT t.id AS "turnId", t.user_message_id AS "userMessageId", t.assistant_message_id AS "assistantMessageId",
        t.conversation_id AS "conversationId", c.account_id AS "accountId", t.model_id AS "modelId",
        t.config_version_id AS "configVersionId", t.request_id AS "requestId"
      FROM conversation_turns t JOIN conversations c ON c.id = t.conversation_id
      ${expired ? "WHERE t.status = 'generating' AND t.lease_expires_at <= clock_timestamp() ORDER BY t.lease_expires_at, t.id"
        : "WHERE t.status = 'queued' ORDER BY t.queued_at, t.id"}
      LIMIT 1 FOR UPDATE OF t SKIP LOCKED
    `);
    return rows[0];
  }

  async history(turn: QueuedTurn) {
    const { rows } = await this.pool.query<HistoryMessage>(`
      SELECT m.role, m.content FROM conversation_messages m JOIN conversation_turns t ON t.id = m.turn_id
      WHERE m.conversation_id = $1 AND (m.id = $2 OR t.status = 'completed')
        AND m.position <= (SELECT position FROM conversation_messages WHERE id = $2)
      ORDER BY m.position DESC LIMIT 49
    `, [turn.conversationId, turn.userMessageId]);
    const messages = rows.reverse().filter(({ content }) => content.trim());
    while (messages.length > 1 && (messages[0].role === 'assistant'
      || Buffer.byteLength(runtimeBody(turn, messages)) > MAX_RUNTIME_BODY_BYTES)) {
      const removed = messages.shift();
      if (removed?.role === 'user' && messages[0]?.role === 'assistant') messages.shift();
    }
    return messages;
  }

  appendDelta(turn: QueuedTurn, text: string) {
    return this.transaction(async (tx) => {
      if (!(await this.lockGenerating(tx, turn.turnId))) return false;
      await tx.query('UPDATE conversation_messages SET content = content || $2 WHERE id = $1', [
        turn.assistantMessageId, text,
      ]);
      await this.appendEvent(tx, turn.accountId, 'message.delta', { ...turnEvent(turn), text });
      return true;
    });
  }

  finish(turn: QueuedTurn, error?: GenerationError) {
    return this.transaction(async (tx) => {
      if (await this.lockGenerating(tx, turn.turnId)) await this.finishLocked(tx, turn, error);
    });
  }

  private async lockGenerating(tx: PoolClient, turnId: string) {
    const result = await tx.query(`
      SELECT 1 FROM conversation_turns WHERE id = $1 AND status = 'generating' FOR UPDATE
    `, [turnId]);
    return result.rowCount === 1;
  }

  private async finishLocked(tx: PoolClient, turn: QueuedTurn, error?: GenerationError) {
    await tx.query('UPDATE conversation_turns SET status = $2, lease_expires_at = NULL WHERE id = $1', [
      turn.turnId, error ? 'failed' : 'completed',
    ]);
    const updatedAt = await this.touch(tx, turn.conversationId);
    const data = { ...turnEvent(turn), updatedAt };
    if (error) await this.appendEvent(tx, turn.accountId, 'turn.failed', { ...data, error });
    else await this.appendEvent(tx, turn.accountId, 'turn.completed', data);
  }
}
