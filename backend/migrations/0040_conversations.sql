CREATE TABLE conversations (
  id uuid PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id),
  title text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX conversations_account_updated_idx ON conversations (account_id, updated_at DESC, id);

CREATE TABLE conversation_turns (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES conversations (id),
  idempotency_key text NOT NULL,
  user_message_id uuid NOT NULL UNIQUE,
  assistant_message_id uuid NOT NULL UNIQUE,
  model_id text NOT NULL,
  config_version_id text,
  request_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'generating', 'completed', 'failed')),
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_expires_at timestamptz,
  UNIQUE (conversation_id, idempotency_key),
  UNIQUE (conversation_id, id),
  CHECK ((status = 'generating') = (lease_expires_at IS NOT NULL))
);

CREATE UNIQUE INDEX conversation_turns_active_idx ON conversation_turns (conversation_id)
  WHERE status IN ('queued', 'generating');
CREATE INDEX conversation_turns_queue_idx ON conversation_turns (queued_at, id) WHERE status = 'queued';
CREATE INDEX conversation_turns_lease_idx ON conversation_turns (lease_expires_at, id) WHERE status = 'generating';

CREATE TABLE conversation_messages (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  FOREIGN KEY (conversation_id, turn_id) REFERENCES conversation_turns (conversation_id, id),
  UNIQUE (turn_id, role)
);

CREATE INDEX conversation_messages_order_idx ON conversation_messages (conversation_id, position);

CREATE TABLE conversation_event_cursors (
  account_id text PRIMARY KEY REFERENCES accounts (id),
  last_event_id bigint NOT NULL CHECK (last_event_id >= 0),
  retained_through bigint NOT NULL CHECK (retained_through BETWEEN 0 AND last_event_id)
);

CREATE TABLE conversation_account_events (
  account_id text NOT NULL REFERENCES conversation_event_cursors (account_id),
  id bigint NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (account_id, id)
);
