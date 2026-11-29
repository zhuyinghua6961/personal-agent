ALTER TABLE conversations ADD COLUMN title_pending boolean NOT NULL DEFAULT false;
ALTER TABLE conversations ADD COLUMN title_lease timestamptz;
CREATE INDEX conversation_title_pending_idx ON conversations (updated_at, id) WHERE title_pending;

ALTER TABLE conversation_turns ADD COLUMN web_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE conversation_turns ADD COLUMN attachment_ids uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE conversation_messages ADD COLUMN web jsonb;
ALTER TABLE conversation_files ADD COLUMN message_id uuid REFERENCES conversation_messages (id);
ALTER TABLE conversation_files ADD COLUMN generated boolean NOT NULL DEFAULT false;

CREATE TABLE draft_attachments (
    object_id uuid PRIMARY KEY REFERENCES stored_objects (id) ON DELETE CASCADE,
    account_id text NOT NULL REFERENCES accounts (id),
    upload_id uuid NOT NULL,
    checksum text NOT NULL,
    UNIQUE (account_id, upload_id)
);
