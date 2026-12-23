CREATE TABLE account_mailboxes (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 40),
    email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 254),
    provider text NOT NULL CHECK (provider IN ('qq', '163', '126', 'gmail', 'outlook', 'almail', 'exmail', 'custom')),
    imap_host text NOT NULL CHECK (char_length(imap_host) BETWEEN 1 AND 253),
    imap_port integer NOT NULL CHECK (imap_port BETWEEN 1 AND 65535),
    imap_encryption text NOT NULL CHECK (imap_encryption IN ('tls', 'starttls')),
    smtp_host text NOT NULL CHECK (char_length(smtp_host) BETWEEN 1 AND 253),
    smtp_port integer NOT NULL CHECK (smtp_port BETWEEN 1 AND 65535),
    smtp_encryption text NOT NULL CHECK (smtp_encryption IN ('tls', 'starttls')),
    username text NOT NULL CHECK (char_length(username) BETWEEN 1 AND 254),
    secret_ref text NOT NULL CHECK (secret_ref <> ''),
    is_default boolean NOT NULL DEFAULT false,
    enabled boolean NOT NULL DEFAULT true,
    last_verified_at timestamptz,
    last_verify_status text NOT NULL DEFAULT 'unverified' CHECK (last_verify_status IN ('unverified', 'verified', 'failed')),
    last_verify_error_code text NOT NULL DEFAULT '',
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (account_id, email)
);

CREATE INDEX account_mailboxes_account_idx ON account_mailboxes (account_id, is_default DESC, created_at, id);
CREATE UNIQUE INDEX account_mailboxes_single_default_idx ON account_mailboxes (account_id) WHERE is_default;

CREATE TABLE email_skill_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    list_limit integer NOT NULL DEFAULT 50 CHECK (list_limit BETWEEN 10 AND 200),
    batch_read_limit integer NOT NULL DEFAULT 10 CHECK (batch_read_limit BETWEEN 1 AND 30),
    max_total_read_limit integer NOT NULL DEFAULT 50 CHECK (max_total_read_limit BETWEEN 1 AND 200 AND max_total_read_limit >= batch_read_limit),
    max_attachment_mb integer NOT NULL DEFAULT 20 CHECK (max_attachment_mb BETWEEN 1 AND 50),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
);

INSERT INTO email_skill_settings DEFAULT VALUES;

CREATE TABLE email_action_drafts (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    turn_id uuid NOT NULL REFERENCES conversation_turns (id) ON DELETE CASCADE,
    mailbox_id uuid REFERENCES account_mailboxes (id) ON DELETE SET NULL,
    kind text NOT NULL CHECK (kind IN ('compose', 'organize')),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'executing', 'executed', 'cancelled', 'superseded', 'failed', 'expired')),
    draft_payload jsonb NOT NULL,
    final_payload jsonb,
    result_payload jsonb,
    error_code text NOT NULL DEFAULT '',
    error_message text NOT NULL DEFAULT '',
    idempotency_key text NOT NULL DEFAULT '',
    confirmed_at timestamptz,
    executed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX email_action_drafts_conversation_idx ON email_action_drafts (conversation_id, created_at DESC, id DESC);
CREATE INDEX email_action_drafts_turn_idx ON email_action_drafts (turn_id);
CREATE INDEX email_action_drafts_mailbox_pending_idx ON email_action_drafts (mailbox_id) WHERE status = 'pending';

ALTER TABLE conversation_files
    ADD COLUMN source_kind text NOT NULL DEFAULT 'uploaded' CHECK (source_kind IN ('uploaded', 'generated', 'email_attachment')),
    ADD COLUMN source_meta jsonb;

UPDATE conversation_files SET source_kind = 'generated' WHERE generated AND source_kind = 'uploaded';

CREATE INDEX conversation_files_source_kind_idx ON conversation_files (conversation_id, source_kind, created_at DESC, object_id DESC);
