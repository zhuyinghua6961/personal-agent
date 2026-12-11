ALTER TABLE conversations ADD COLUMN unread_result_message_id uuid
  REFERENCES conversation_messages (id) ON DELETE SET NULL;

CREATE INDEX conversations_unread_result_idx ON conversations (unread_result_message_id)
  WHERE unread_result_message_id IS NOT NULL;
