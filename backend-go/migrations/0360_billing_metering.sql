ALTER TABLE billing_ledger_entries DROP CONSTRAINT billing_ledger_entries_kind_check;
ALTER TABLE billing_ledger_entries ADD CHECK (kind IN ('grant','redemption','deduction','expiration','charge'));

CREATE TABLE billing_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    channel text NOT NULL CHECK (channel IN ('web','scheduled','qq')),
    source_id uuid NOT NULL,
    turn_id uuid UNIQUE,
    account_id text NOT NULL REFERENCES accounts(id),
    model_version uuid NOT NULL,
    model_id text NOT NULL,
    provider_id text NOT NULL,
    upstream_model text NOT NULL,
    currency text NOT NULL,
    phase text NOT NULL CHECK (phase IN ('shadow','live')),
    prices bigint[] NOT NULL CHECK (cardinality(prices)=4 AND 0<=ALL(prices)),
    usage_format text NOT NULL CHECK (usage_format IN ('cache-read','cache-read-write','uncached')),
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','reserved','waiting','charged','waived')),
    reserve bigint NOT NULL DEFAULT 0 CHECK (reserve>=0),
    charged bigint NOT NULL DEFAULT 0 CHECK (charged BETWEEN 0 AND reserve),
    calculated bigint CHECK (calculated>=0),
    ledger_id uuid REFERENCES billing_ledger_entries(id),
    reason text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    delivery_deadline timestamptz,
    start_deadline timestamptz,
    started_at timestamptz,
    next_check timestamptz,
    UNIQUE(channel, source_id),
    UNIQUE(account_id, id)
);
CREATE INDEX billing_requests_due ON billing_requests(next_check,id) WHERE next_check IS NOT NULL;

CREATE TABLE billing_holds (
    account_id text NOT NULL,
    request_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    position integer NOT NULL,
    amount bigint NOT NULL CHECK (amount>0),
    PRIMARY KEY(request_id,position),
    UNIQUE(request_id,grant_id),
    FOREIGN KEY(account_id,request_id) REFERENCES billing_requests(account_id,id),
    FOREIGN KEY(account_id,grant_id) REFERENCES billing_grants(account_id,id)
);

CREATE TABLE billing_delivery_facts (
    request_id uuid PRIMARY KEY REFERENCES billing_requests(id),
    outcome text NOT NULL CHECK (outcome IN ('delivered','user_cancelled_visible','user_cancelled_empty','failed')),
    recorded_at timestamptz NOT NULL,
    reason text
);

CREATE TABLE billing_usage_events (
    request_id uuid PRIMARY KEY REFERENCES billing_requests(id),
    payload jsonb NOT NULL,
    received_at timestamptz NOT NULL
);

CREATE TABLE billing_usage_conflicts (
    request_id uuid PRIMARY KEY REFERENCES billing_requests(id),
    last_seen_at timestamptz NOT NULL,
    occurrences bigint NOT NULL DEFAULT 1
);

ALTER TABLE im_jobs ADD COLUMN generation_until timestamptz;
ALTER TABLE im_jobs ADD COLUMN main_answer boolean NOT NULL DEFAULT false;
ALTER TABLE conversation_turns ADD COLUMN billing_quote_version uuid;

CREATE FUNCTION invalidate_qq_billing_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.kind = 'chat' AND OLD.state IN ('queued','ready','sending') THEN
        WITH invalidated AS (
            UPDATE billing_requests SET next_check=clock_timestamp()
            WHERE channel='qq' AND source_id=OLD.id AND state NOT IN ('charged','waived')
            RETURNING id
        )
        INSERT INTO billing_delivery_facts(request_id,outcome,recorded_at,reason)
        SELECT id,'failed',clock_timestamp(),'QQ_JOB_REMOVED' FROM invalidated
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN OLD;
END;
$$;
CREATE TRIGGER invalidate_qq_billing_on_delete
    AFTER DELETE ON im_jobs FOR EACH ROW EXECUTE FUNCTION invalidate_qq_billing_request();
CREATE TRIGGER invalidate_qq_billing_on_reset
    AFTER UPDATE OF state ON im_jobs FOR EACH ROW
    WHEN (OLD.state<>NEW.state AND NEW.state='unknown')
    EXECUTE FUNCTION invalidate_qq_billing_request();
