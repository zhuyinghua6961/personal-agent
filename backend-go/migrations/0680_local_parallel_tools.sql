ALTER TABLE agent_local_tool_calls
    ADD COLUMN decision_call_id uuid REFERENCES agent_decisions(model_call_id) ON DELETE CASCADE,
    ADD COLUMN item_index integer NOT NULL DEFAULT 0 CHECK (item_index >= 0);

UPDATE agent_local_tool_calls
SET decision_call_id = call_id
WHERE decision_call_id IS NULL;

ALTER TABLE agent_local_tool_calls
    ALTER COLUMN decision_call_id SET NOT NULL;

ALTER TABLE agent_local_tool_calls
    DROP CONSTRAINT agent_local_tool_calls_call_id_fkey;

CREATE UNIQUE INDEX agent_local_tool_calls_decision_item
    ON agent_local_tool_calls(decision_call_id, item_index);
