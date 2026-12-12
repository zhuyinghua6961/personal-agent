CREATE TABLE table_transform_drafts (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    turn_id uuid NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
    root_turn_id uuid NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('pending', 'executed', 'superseded', 'failed')),
    output_filename text NOT NULL,
    summary text NOT NULL DEFAULT '',
    source_object_ids uuid[] NOT NULL DEFAULT '{}',
    template_object_id uuid NOT NULL,
    inspect_summary jsonb NOT NULL,
    mapping_spec jsonb NOT NULL,
    preview jsonb NOT NULL,
    warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
    preflight_checks jsonb NOT NULL DEFAULT '[]'::jsonb,
    result_turn_id uuid REFERENCES conversation_turns(id) ON DELETE SET NULL,
    result_object_id uuid REFERENCES stored_objects(id) ON DELETE SET NULL,
    audit_report jsonb,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    executed_at timestamptz
);

CREATE INDEX table_transform_drafts_conversation_idx
    ON table_transform_drafts (conversation_id, created_at DESC);

CREATE UNIQUE INDEX table_transform_drafts_turn_idx
    ON table_transform_drafts (turn_id);

ALTER TABLE conversation_turns
    ADD COLUMN transform_confirm jsonb;

CREATE UNIQUE INDEX conversation_turns_transform_confirm_idx
    ON conversation_turns (conversation_id, (transform_confirm->>'draftId'))
    WHERE transform_confirm IS NOT NULL AND status <> 'failed';
