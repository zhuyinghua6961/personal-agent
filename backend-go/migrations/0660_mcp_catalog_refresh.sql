ALTER TABLE mcp_connections
    ADD COLUMN catalog_missing_tools text[] NOT NULL DEFAULT '{}',
    ADD COLUMN catalog_checked_at timestamptz,
    ADD COLUMN catalog_error text,
    ADD COLUMN catalog_changed_at timestamptz,
    ADD COLUMN catalog_next_check_at timestamptz;

CREATE INDEX mcp_connections_catalog_check_idx
    ON mcp_connections (COALESCE(catalog_next_check_at, '-infinity'::timestamptz), id)
    WHERE enabled;
