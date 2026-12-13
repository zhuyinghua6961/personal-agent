CREATE TABLE billing_wallet_currency (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    currency text UNIQUE NOT NULL CHECK (currency ~ '^[A-Z]{3}$')
);

CREATE TABLE billing_wallets (
    account_id text PRIMARY KEY REFERENCES accounts(id),
    currency text NOT NULL REFERENCES billing_wallet_currency(currency),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0)
);

CREATE TABLE billing_grants (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES billing_wallets(account_id),
    source text NOT NULL CHECK (source IN ('grant', 'redemption')),
    original bigint NOT NULL CHECK (original BETWEEN 1 AND 1000000000000000),
    remaining bigint NOT NULL CHECK (remaining BETWEEN 0 AND original),
    reserved bigint NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND remaining),
    created_at timestamptz NOT NULL,
    expires_at timestamptz CHECK (expires_at > created_at),
    UNIQUE (account_id, id)
);

CREATE INDEX billing_grants_wallet_idx ON billing_grants (account_id, created_at DESC, id DESC);
CREATE INDEX billing_grants_expiry_idx ON billing_grants (expires_at, account_id)
    WHERE expires_at IS NOT NULL AND remaining > reserved;

CREATE TABLE billing_ledger_entries (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES billing_wallets(account_id),
    kind text NOT NULL CHECK (kind IN ('grant', 'redemption', 'deduction', 'expiration')),
    amount bigint NOT NULL CHECK (abs(amount) BETWEEN 1 AND 1000000000000000),
    actor_id text REFERENCES accounts(id),
    created_at timestamptz NOT NULL,
    UNIQUE (account_id, id),
    CHECK ((kind IN ('grant', 'redemption')) = (amount > 0))
);

CREATE INDEX billing_ledger_wallet_idx ON billing_ledger_entries (account_id, created_at DESC, id DESC);

CREATE TABLE billing_ledger_allocations (
    account_id text NOT NULL,
    entry_id uuid NOT NULL,
    grant_id uuid NOT NULL,
    amount bigint NOT NULL CHECK (abs(amount) BETWEEN 1 AND 1000000000000000),
    PRIMARY KEY (entry_id, grant_id),
    FOREIGN KEY (account_id, entry_id) REFERENCES billing_ledger_entries(account_id, id),
    FOREIGN KEY (account_id, grant_id) REFERENCES billing_grants(account_id, id)
);

CREATE TABLE billing_admin_operations (
    actor_id text NOT NULL REFERENCES accounts(id),
    operation text NOT NULL,
    idempotency_key text NOT NULL,
    input_hash bytea NOT NULL CHECK (octet_length(input_hash) = 32),
    result jsonb NOT NULL,
    PRIMARY KEY (actor_id, operation, idempotency_key)
);

CREATE TABLE billing_redemption_batches (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    amount bigint NOT NULL CHECK (amount BETWEEN 1 AND 1000000000000000),
    quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 500),
    redeem_until timestamptz CHECK (redeem_until > created_at),
    grant_valid_days integer CHECK (grant_valid_days BETWEEN 1 AND 3650),
    created_at timestamptz NOT NULL
);

CREATE TABLE billing_redemption_codes (
    id uuid PRIMARY KEY,
    batch_id uuid NOT NULL REFERENCES billing_redemption_batches(id),
    key_id text NOT NULL,
    digest bytea NOT NULL CHECK (octet_length(digest) = 32),
    masked text NOT NULL,
    disabled_at timestamptz,
    UNIQUE (key_id, digest)
);

CREATE INDEX billing_redemption_codes_batch_idx ON billing_redemption_codes (batch_id, id);

CREATE TABLE billing_redemptions (
    code_id uuid PRIMARY KEY REFERENCES billing_redemption_codes(id),
    account_id text NOT NULL REFERENCES billing_wallets(account_id),
    grant_id uuid NOT NULL UNIQUE,
    entry_id uuid NOT NULL UNIQUE,
    created_at timestamptz NOT NULL,
    FOREIGN KEY (account_id, grant_id) REFERENCES billing_grants(account_id, id),
    FOREIGN KEY (account_id, entry_id) REFERENCES billing_ledger_entries(account_id, id)
);

CREATE INDEX billing_redemptions_account_idx ON billing_redemptions (account_id, created_at DESC);
