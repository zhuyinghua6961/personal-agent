CREATE TABLE agent_decisions (
    turn_id uuid NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
    attempt_id uuid REFERENCES agent_task_attempts(id) ON DELETE CASCADE,
    position integer NOT NULL CHECK (position > 0),
    model_call_id uuid PRIMARY KEY,
    instruction_cursor bigint NOT NULL CHECK (instruction_cursor >= 0),
    dispatched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    action jsonb,
    error_code text,
    action_started_at timestamptz,
    action_result jsonb,
    CONSTRAINT agent_decision_executed CHECK (action_result IS NULL OR action IS NOT NULL),
    CONSTRAINT agent_decision_outcome CHECK (action IS NULL OR error_code IS NULL),
    UNIQUE NULLS NOT DISTINCT (turn_id, attempt_id, position)
);

ALTER TABLE conversation_turns ADD COLUMN agent_answer_dispatched_at timestamptz;
