ALTER TABLE conversation_turns
    ADD COLUMN prompt_version text CHECK (prompt_version ~ '^[0-9a-f]{64}$'),
    ADD COLUMN context_budget jsonb,
    ADD COLUMN failure_code text,
    ADD COLUMN failure_message text;

CREATE TABLE conversation_context_summaries (
    conversation_id uuid PRIMARY KEY REFERENCES conversations (id),
    through_position bigint NOT NULL CHECK (through_position > 0),
    through_message_id uuid NOT NULL REFERENCES conversation_messages (id),
    summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
    prompt_version text NOT NULL CHECK (prompt_version ~ '^[0-9a-f]{64}$'),
    model_id text NOT NULL,
    upstream_model text NOT NULL,
    config_version_id text,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
