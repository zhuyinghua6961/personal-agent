ALTER TABLE conversation_turns ADD COLUMN agent_inputs_frozen_at timestamptz;

CREATE TABLE agent_turn_instructions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    turn_id uuid NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
    operation_id uuid NOT NULL,
    content text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (turn_id, operation_id)
);

CREATE INDEX agent_turn_instructions_turn_history ON agent_turn_instructions(turn_id, id);
