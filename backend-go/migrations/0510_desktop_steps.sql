ALTER TABLE billing_requests DROP CONSTRAINT billing_requests_channel_check;
ALTER TABLE billing_requests ADD CHECK (channel IN ('web','scheduled','qq','desktop'));

-- Keep dispatch receipts and configuration identifiers, without local conversation content.
CREATE TABLE desktop_attempts (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    session_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    model_id text NOT NULL,
    model_version uuid,
    prompt_version text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE desktop_steps (
    id uuid PRIMARY KEY,
    attempt_id uuid NOT NULL REFERENCES desktop_attempts(id) ON DELETE CASCADE,
    operation text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
