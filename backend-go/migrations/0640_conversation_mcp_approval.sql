ALTER TABLE conversations ADD COLUMN mcp_allow_conversation boolean NOT NULL DEFAULT false;

ALTER TABLE mcp_confirmations DROP CONSTRAINT mcp_confirmations_decision_check,
    ADD CHECK (decision IN ('allow', 'allow_conversation', 'skip'));

ALTER TABLE agent_mcp_confirmations DROP CONSTRAINT agent_mcp_confirmations_decision_check,
    ADD CHECK (decision IN ('allow', 'allow_conversation', 'skip', 'expired', 'invalidated'));
