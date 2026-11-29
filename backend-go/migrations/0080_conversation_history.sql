ALTER TABLE conversations
    ADD COLUMN pinned boolean NOT NULL DEFAULT false,
    ADD COLUMN archived boolean NOT NULL DEFAULT false,
    ADD COLUMN first_turn_key text,
    ADD CONSTRAINT conversations_account_first_turn_key UNIQUE (account_id, first_turn_key),
    ADD CONSTRAINT conversations_archived_unpinned CHECK (NOT archived OR NOT pinned);
