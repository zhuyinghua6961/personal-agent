ALTER TABLE agent_task_attempts
    ADD COLUMN resume_pending boolean NOT NULL DEFAULT false;
ALTER TABLE agent_decisions
    ADD COLUMN mcp_invocation jsonb;

CREATE TABLE agent_answer_calls (
    call_id uuid PRIMARY KEY,
    turn_id uuid NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
    billing_request_id uuid UNIQUE REFERENCES billing_requests(id) ON DELETE SET NULL,
    provider_request_id text NOT NULL,
    dispatched_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    superseded_at timestamptz,
    recovery_decision text CHECK (recovery_decision IN ('keep','regenerate')),
    recovery_model_call_id uuid,
    draft_text text,
    workbook text,
    document_body text,
    document_description text,
    UNIQUE (turn_id, call_id)
);

ALTER TABLE conversation_turns ADD COLUMN agent_answer_call_id uuid;
ALTER TABLE conversation_turns ADD CONSTRAINT agent_answer_call_belongs_to_turn
    FOREIGN KEY (id, agent_answer_call_id) REFERENCES agent_answer_calls(turn_id, call_id) DEFERRABLE;
