ALTER TABLE conversation_turns ADD COLUMN requested_export jsonb;
ALTER TABLE conversation_turns ADD COLUMN export_plan jsonb;
ALTER TABLE conversation_turns ADD COLUMN export_result jsonb;
ALTER TABLE conversation_turns ADD COLUMN answer_sources jsonb;
CREATE UNIQUE INDEX conversation_generated_message_idx ON conversation_files(message_id) WHERE generated;
