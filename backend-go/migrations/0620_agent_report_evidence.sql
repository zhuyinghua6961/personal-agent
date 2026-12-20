ALTER TABLE agent_task_attempts ADD COLUMN report_details jsonb;

CREATE TABLE agent_report_uses (
    answer_call_id uuid NOT NULL REFERENCES agent_answer_calls(call_id) ON DELETE CASCADE,
    attempt_id uuid NOT NULL REFERENCES agent_task_attempts(id) ON DELETE CASCADE,
    PRIMARY KEY (answer_call_id, attempt_id)
);
CREATE INDEX agent_report_uses_by_attempt ON agent_report_uses(attempt_id);
