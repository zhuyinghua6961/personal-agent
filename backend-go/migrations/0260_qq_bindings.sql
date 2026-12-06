CREATE TABLE qq_bindings (
    id uuid PRIMARY KEY,
    account_id text NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
    app_id text NOT NULL UNIQUE,
    credentials bytea NOT NULL,
    model_id text NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    revision bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE qq_connection_status (
    binding_id uuid PRIMARY KEY REFERENCES qq_bindings(id) ON DELETE CASCADE,
    revision bigint NOT NULL,
    connected_until timestamptz NOT NULL
);

ALTER TABLE im_instances ADD COLUMN owner_account_id text REFERENCES accounts(id) ON DELETE CASCADE;
