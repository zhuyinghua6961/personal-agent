ALTER TABLE conversations ADD COLUMN local_device_id uuid;
ALTER TABLE conversation_turns ADD COLUMN local_workspace jsonb;
ALTER TABLE conversation_account_events ADD COLUMN local_device_id uuid;

CREATE TABLE agent_local_tool_calls (
    call_id uuid PRIMARY KEY REFERENCES agent_decisions(model_call_id) ON DELETE CASCADE,
    turn_id uuid NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
    tool text NOT NULL,
    arguments jsonb NOT NULL,
    expires_at timestamptz NOT NULL,
    receipt jsonb
);
CREATE INDEX agent_local_tool_calls_turn ON agent_local_tool_calls(turn_id);
