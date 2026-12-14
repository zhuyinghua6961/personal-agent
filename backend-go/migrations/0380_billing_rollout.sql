CREATE TABLE billing_live_control (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    paused boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 1
);
INSERT INTO billing_live_control DEFAULT VALUES;

CREATE TABLE billing_integrity_cursor (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    last_grant uuid,
    last_checked_at timestamptz
);
INSERT INTO billing_integrity_cursor DEFAULT VALUES;

CREATE TABLE billing_integrity_alerts (
    grant_id uuid PRIMARY KEY REFERENCES billing_grants(id),
    first_seen_at timestamptz NOT NULL,
    checked_at timestamptz NOT NULL,
    balance_mismatch boolean NOT NULL,
    hold_mismatch boolean NOT NULL,
    CHECK (balance_mismatch OR hold_mismatch)
);

CREATE INDEX billing_allocations_by_grant ON billing_ledger_allocations(grant_id);
CREATE INDEX billing_holds_by_grant ON billing_holds(grant_id);
