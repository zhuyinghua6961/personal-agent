ALTER TABLE conversations ADD COLUMN context_revision bigint NOT NULL DEFAULT 0;

ALTER TABLE conversation_turns ADD COLUMN submitted_message_bytes integer
    GENERATED ALWAYS AS (octet_length(submitted_messages::text)) STORED;

DELETE FROM conversation_context_summaries s
WHERE EXISTS (
    SELECT 1 FROM conversation_turns t
    JOIN conversation_messages u ON u.id=t.user_message_id
    CROSS JOIN LATERAL unnest(t.attachment_ids) AS a(id)
    WHERE t.conversation_id=s.conversation_id AND u.position<=s.through_position
      AND NOT EXISTS (SELECT 1 FROM conversation_files f WHERE f.conversation_id=t.conversation_id AND f.object_id=a.id)
);
