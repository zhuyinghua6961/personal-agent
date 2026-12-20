ALTER TABLE agent_decisions ADD COLUMN action_provider_call_id uuid UNIQUE;

CREATE TABLE agent_artifacts (
    object_id uuid PRIMARY KEY REFERENCES conversation_files(object_id) ON DELETE CASCADE,
    call_id uuid NOT NULL UNIQUE REFERENCES agent_decisions(model_call_id) ON DELETE CASCADE,
    activity_id bigint UNIQUE REFERENCES agent_task_events(id) ON DELETE SET NULL,
    format text NOT NULL CHECK (format IN ('markdown', 'docx', 'pdf', 'xlsx'))
);

ALTER TABLE conversation_turns ADD COLUMN agent_adopted_artifact_id uuid
    REFERENCES agent_artifacts(object_id) ON DELETE SET NULL;
