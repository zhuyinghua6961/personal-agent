CREATE TABLE conversation_web_snapshots (
    id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    step_key text NOT NULL,
    url text NOT NULL,
    title text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('page_body', 'search_summary')),
    content text NOT NULL CHECK (length(content) > 0),
    clipped boolean NOT NULL,
    fetched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (id),
    UNIQUE (conversation_id, id),
    UNIQUE (turn_id, step_key, url, kind),
    FOREIGN KEY (conversation_id, turn_id) REFERENCES conversation_turns (conversation_id, id) ON DELETE CASCADE,
    FOREIGN KEY (turn_id, step_key) REFERENCES conversation_turn_steps (turn_id, step_key) ON DELETE CASCADE
);

CREATE INDEX conversation_web_snapshots_history_idx ON conversation_web_snapshots
    (conversation_id, fetched_at DESC, id);

CREATE TABLE conversation_web_submissions (
    conversation_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    snapshot_id uuid NOT NULL,
    passages jsonb NOT NULL CHECK (jsonb_typeof(passages) = 'array' AND jsonb_array_length(passages) > 0),
    PRIMARY KEY (turn_id, snapshot_id),
    FOREIGN KEY (conversation_id, turn_id) REFERENCES conversation_turns (conversation_id, id) ON DELETE CASCADE,
    FOREIGN KEY (conversation_id, snapshot_id) REFERENCES conversation_web_snapshots (conversation_id, id) ON DELETE CASCADE
);
