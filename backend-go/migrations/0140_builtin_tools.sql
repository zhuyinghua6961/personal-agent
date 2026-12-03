CREATE TABLE builtin_tool_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    credential_ref text,
    credential_revision bigint NOT NULL DEFAULT 0
);

INSERT INTO builtin_tool_settings DEFAULT VALUES;

CREATE TABLE builtin_tool_tests (
    capability text PRIMARY KEY CHECK (capability IN ('ocr', 'search', 'fetch')),
    credential_revision bigint NOT NULL,
    tested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    duration_ms bigint NOT NULL CHECK (duration_ms >= 0),
    error_code text
);
