CREATE TABLE mcp_call_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    result_limit_kib integer NOT NULL CHECK (result_limit_kib BETWEEN 1 AND 4096),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
);

INSERT INTO mcp_call_settings (result_limit_kib) VALUES (1024);
