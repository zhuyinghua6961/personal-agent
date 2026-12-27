ALTER TABLE agent_local_tool_calls ADD COLUMN browser_claimed_at timestamptz;
ALTER TABLE conversation_web_snapshots ADD COLUMN capture_method text
    CHECK (capture_method IS NULL OR capture_method = 'desktop_browser');
