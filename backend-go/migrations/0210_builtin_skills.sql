ALTER TABLE conversation_turns
    ADD COLUMN requested_skill_id text NOT NULL DEFAULT '',
    ADD COLUMN skill jsonb,
    ADD COLUMN skill_catalog jsonb,
    ADD COLUMN skill_evidence_revision bigint,
    ADD COLUMN skill_attachment_ids uuid[] NOT NULL DEFAULT '{}',
    ADD COLUMN skill_evidence_invalid boolean NOT NULL DEFAULT false;

CREATE TABLE conversation_skill_stage_results (
    turn_id uuid NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
    operation_key text NOT NULL,
    result jsonb NOT NULL,
    PRIMARY KEY (turn_id, operation_key)
);

ALTER TABLE model_calls DROP CONSTRAINT model_calls_purpose_check;
ALTER TABLE model_calls ADD CONSTRAINT model_calls_purpose_check
    CHECK (purpose IN ('answer','intent','summary','vision','ocr','title','skill_analysis'));
