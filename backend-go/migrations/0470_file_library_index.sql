CREATE INDEX IF NOT EXISTS conversation_files_created_object_idx
    ON conversation_files (created_at DESC, object_id DESC);
