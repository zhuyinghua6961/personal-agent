ALTER TABLE conversation_turns
    ADD COLUMN follow_up_state text,
    ADD COLUMN follow_up_deadline_at timestamptz,
    ADD COLUMN follow_up_questions jsonb,
    ADD COLUMN follow_up_from_message_id uuid,
    ADD CONSTRAINT conversation_turns_follow_up_check CHECK (
        CASE
            WHEN follow_up_state IS NULL OR follow_up_state = 'skipped'
                THEN follow_up_deadline_at IS NULL AND follow_up_questions IS NULL
            WHEN follow_up_state IN ('pending', 'running')
                THEN status = 'completed' AND follow_up_deadline_at IS NOT NULL AND follow_up_questions IS NULL
            WHEN follow_up_state = 'ready' AND jsonb_typeof(follow_up_questions) = 'array'
                THEN status = 'completed' AND follow_up_deadline_at IS NULL
                    AND jsonb_array_length(follow_up_questions) BETWEEN 3 AND 4
            ELSE false
        END
    );

CREATE INDEX conversation_turns_follow_up_idx
    ON conversation_turns (follow_up_deadline_at, id) WHERE follow_up_state IN ('pending', 'running');

ALTER TABLE model_calls DROP CONSTRAINT model_calls_purpose_check;
ALTER TABLE model_calls ADD CONSTRAINT model_calls_purpose_check
    CHECK (purpose IN ('answer','intent','summary','vision','ocr','title','skill_analysis','follow_up'));
