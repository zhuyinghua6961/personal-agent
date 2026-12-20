CREATE TABLE agent_mcp_confirmations (
    call_id uuid PRIMARY KEY REFERENCES agent_decisions(model_call_id) ON DELETE CASCADE,
    invocation jsonb NOT NULL,
    target text NOT NULL,
    expires_at timestamptz NOT NULL,
    decision text CHECK (decision IN ('allow', 'skip', 'expired', 'invalidated'))
);
