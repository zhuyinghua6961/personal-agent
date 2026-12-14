CREATE TABLE billing_price_sync_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 1,
    config jsonb NOT NULL DEFAULT '{"hours":24,"automatic":false,"usdRate":"","mappings":{}}',
    updated_at timestamptz,
    next_at timestamptz,
    lease_id uuid,
    lease_until timestamptz
);
INSERT INTO billing_price_sync_settings DEFAULT VALUES;

CREATE TABLE billing_price_sync_runs (
    id uuid PRIMARY KEY,
    actor_id text REFERENCES accounts(id),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    finished_at timestamptz,
    digest text,
    failure text,
    result jsonb
);
CREATE INDEX billing_price_sync_runs_recent ON billing_price_sync_runs(started_at DESC,id DESC);

CREATE TABLE billing_price_candidates (
    model_id text PRIMARY KEY,
    id uuid NOT NULL UNIQUE,
    run_id uuid NOT NULL REFERENCES billing_price_sync_runs(id),
    settings_revision bigint NOT NULL,
    draft_revision bigint NOT NULL,
    details jsonb NOT NULL,
    applied_at timestamptz
);

CREATE INDEX billing_requests_account_history ON billing_requests(account_id,created_at DESC,id DESC);
CREATE INDEX billing_requests_history ON billing_requests(created_at DESC,id DESC);
ALTER TABLE billing_requests ADD COLUMN settled_at timestamptz;
UPDATE billing_requests b SET settled_at=l.created_at FROM billing_ledger_entries l WHERE l.id=b.ledger_id;

ALTER TABLE billing_ledger_entries DROP CONSTRAINT billing_ledger_entries_check;
ALTER TABLE billing_ledger_entries DROP CONSTRAINT billing_ledger_entries_kind_check;
ALTER TABLE billing_ledger_entries ADD CHECK (kind IN ('grant','redemption','deduction','expiration','charge','reversal'));
ALTER TABLE billing_ledger_entries ADD CHECK ((kind IN ('grant','redemption','reversal'))=(amount>0));

CREATE UNIQUE INDEX billing_requests_ledger ON billing_requests(ledger_id) WHERE ledger_id IS NOT NULL;
CREATE TABLE billing_reversals (
    charge_id uuid PRIMARY KEY REFERENCES billing_ledger_entries(id),
    entry_id uuid NOT NULL UNIQUE REFERENCES billing_ledger_entries(id)
);
