ALTER TABLE attachment_document_segments ADD COLUMN location jsonb;
ALTER TABLE conversation_turns ADD COLUMN time_zone text NOT NULL DEFAULT '';

CREATE TABLE model_vision_checks (
    fingerprint text PRIMARY KEY,
    verified_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
