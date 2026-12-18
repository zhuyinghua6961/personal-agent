CREATE TABLE mcp_template_settings (
    id text PRIMARY KEY,
    enabled boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 1
);
INSERT INTO mcp_template_settings (id) VALUES ('github');

CREATE TABLE mcp_connections (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    template text REFERENCES mcp_template_settings(id),
    name text NOT NULL,
    endpoint text NOT NULL,
    secret bytea,
    enabled boolean NOT NULL DEFAULT false,
    automatic boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 1,
    template_revision bigint,
    tools jsonb NOT NULL DEFAULT '[]',
    tested_at timestamptz,
    test_error text,
    candidate jsonb,
    candidate_secret bytea,
    candidate_id uuid
);
CREATE INDEX mcp_connections_account_idx ON mcp_connections(account_id, id);

ALTER TABLE conversation_turns ADD COLUMN mcp_selection jsonb;
ALTER TABLE conversation_turns ADD COLUMN mcp_snapshot jsonb;
CREATE TABLE mcp_confirmations (
    turn_id uuid PRIMARY KEY REFERENCES conversation_turns(id) ON DELETE CASCADE,
    plan bytea,
    decision text CHECK (decision IN ('allow', 'skip')),
    continuation_id uuid REFERENCES conversation_turns(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX mcp_confirmations_expiry_idx ON mcp_confirmations(expires_at) WHERE plan IS NOT NULL;
