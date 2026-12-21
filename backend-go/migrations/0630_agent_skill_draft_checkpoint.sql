ALTER TABLE agent_answer_calls
    ADD COLUMN skill_draft jsonb,
    ALTER COLUMN provider_request_id DROP NOT NULL;
