ALTER TABLE billing_requests ADD COLUMN agent_turn_id uuid;
ALTER TABLE billing_requests ADD CONSTRAINT billing_agent_turn_request
    CHECK (agent_turn_id IS NULL OR (channel = 'web' AND turn_id IS NULL));
CREATE INDEX billing_requests_agent_turn ON billing_requests(agent_turn_id) WHERE agent_turn_id IS NOT NULL;

ALTER TABLE agent_task_attempts ADD COLUMN report_dispatched_at timestamptz;
