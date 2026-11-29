ALTER TABLE conversation_turns ADD COLUMN thinking_mode text NOT NULL DEFAULT 'default'
    CHECK (thinking_mode IN ('default', 'enabled', 'disabled'));
ALTER TABLE conversation_turns ADD COLUMN thinking_effort text NOT NULL DEFAULT '';
ALTER TABLE conversation_turns ADD COLUMN retry_of uuid;
ALTER TABLE conversation_turns ADD FOREIGN KEY (conversation_id, retry_of) REFERENCES conversation_turns (conversation_id,id);

CREATE TABLE conversation_turn_steps (
    turn_id uuid NOT NULL REFERENCES conversation_turns (id) ON DELETE CASCADE,
    id bigint GENERATED ALWAYS AS IDENTITY,
    step_key text NOT NULL,
    kind text NOT NULL,
    status text NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
    provider_id text,
    model_id text,
    summary text,
    error_code text,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    PRIMARY KEY (turn_id, id),
    UNIQUE (turn_id, step_key),
    CHECK ((status = 'running') = (finished_at IS NULL))
);

CREATE INDEX conversation_turns_trace_idx ON conversation_turns (queued_at DESC, id DESC);

CREATE TABLE attachment_ocr_pages (
    attachment_id uuid NOT NULL REFERENCES conversation_files (object_id) ON DELETE CASCADE,
    page integer NOT NULL CHECK (page >= 0),
    content text NOT NULL CHECK (length(content) > 0),
    PRIMARY KEY (attachment_id, page)
);
