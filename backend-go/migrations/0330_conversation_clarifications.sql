ALTER TABLE conversation_turns
    ADD COLUMN clarification jsonb,
    ADD COLUMN clarification_reply jsonb;

CREATE UNIQUE INDEX conversation_turns_clarification_reply_idx
    ON conversation_turns (conversation_id, (clarification_reply->>'turnId'))
    WHERE clarification_reply IS NOT NULL AND status <> 'failed';
