ALTER TABLE conversation_turns
    ADD COLUMN session_attachment_ids uuid[] NOT NULL DEFAULT '{}';
