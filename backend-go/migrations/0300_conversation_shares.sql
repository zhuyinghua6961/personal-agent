ALTER TABLE accounts ADD COLUMN share_generation bigint NOT NULL DEFAULT 1;

CREATE TABLE conversation_share_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    enabled boolean NOT NULL DEFAULT false,
    base_url text NOT NULL DEFAULT '',
    revision bigint NOT NULL DEFAULT 1,
    generation bigint NOT NULL DEFAULT 1
);

INSERT INTO conversation_share_settings DEFAULT VALUES;

CREATE TABLE conversation_shares (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts (id),
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    settings_generation bigint NOT NULL,
    account_generation bigint NOT NULL,
    idempotency_key uuid NOT NULL,
    fingerprint bytea NOT NULL,
    snapshot_version integer NOT NULL DEFAULT 1,
    title text NOT NULL,
    messages jsonb NOT NULL,
    snapshot_bytes integer NOT NULL CHECK (snapshot_bytes BETWEEN 1 AND 2097152),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    UNIQUE (account_id, idempotency_key)
);

CREATE INDEX conversation_shares_history_idx ON conversation_shares (conversation_id, created_at DESC, id DESC);
CREATE INDEX conversation_shares_expiry_idx ON conversation_shares ((least(expires_at, revoked_at)));

CREATE TABLE conversation_share_files (
    share_id uuid NOT NULL REFERENCES conversation_shares (id) ON DELETE CASCADE,
    position integer NOT NULL CHECK (position > 0),
    object_id uuid NOT NULL REFERENCES conversation_files (object_id) ON DELETE CASCADE,
    filename text NOT NULL,
    size_bytes bigint NOT NULL,
    PRIMARY KEY (share_id, position)
);

CREATE INDEX conversation_share_files_object_idx ON conversation_share_files (object_id);
