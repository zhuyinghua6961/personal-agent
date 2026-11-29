CREATE TABLE stored_objects (
    id uuid PRIMARY KEY,
    object_key text NOT NULL UNIQUE,
    filename text NOT NULL,
    content_type text NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes > 0),
    cleanup_after timestamptz
);

CREATE INDEX stored_objects_cleanup_idx ON stored_objects (cleanup_after) WHERE cleanup_after IS NOT NULL;

CREATE TABLE account_profiles (
    account_id text PRIMARY KEY REFERENCES accounts (id),
    nickname text CHECK (length(nickname) BETWEEN 1 AND 64),
    avatar_id uuid UNIQUE REFERENCES stored_objects (id)
);

CREATE TABLE conversation_files (
    object_id uuid PRIMARY KEY REFERENCES stored_objects (id),
    conversation_id uuid NOT NULL REFERENCES conversations (id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX conversation_files_order_idx ON conversation_files (conversation_id, created_at, object_id);
