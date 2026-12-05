ALTER TABLE conversation_turns ADD COLUMN dispatch_kind text NOT NULL DEFAULT 'interactive'
    CHECK (dispatch_kind IN ('interactive','scheduled'));

CREATE TABLE message_outbox (
    id uuid PRIMARY KEY,
    topic text NOT NULL CHECK (topic IN ('conversation.interactive','conversation.scheduled','schedule.run','result.conversation')),
    aggregate_id uuid NOT NULL,
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    published_at timestamptz,
    claimed_until timestamptz,
    generation bigint NOT NULL DEFAULT 0,
    attempts integer NOT NULL DEFAULT 0,
    UNIQUE (topic, aggregate_id)
);
CREATE INDEX message_outbox_pending ON message_outbox (available_at,id) WHERE published_at IS NULL;
