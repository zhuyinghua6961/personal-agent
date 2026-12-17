ALTER TABLE scheduled_tasks
    ADD COLUMN email_on_success boolean NOT NULL DEFAULT false,
    ADD COLUMN email_on_failure boolean NOT NULL DEFAULT false,
    ADD COLUMN email_success_version bigint NOT NULL DEFAULT 0,
    ADD COLUMN email_failure_version bigint NOT NULL DEFAULT 0;

CREATE TABLE scheduled_task_emails (
    run_id uuid PRIMARY KEY REFERENCES scheduled_task_runs(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('success', 'failure')),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'preparing', 'sending', 'sent', 'failed', 'skipped', 'unknown')),
    error_code text,
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    finished_at timestamptz,
    next_attempt_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    expires_at timestamptz NOT NULL DEFAULT (statement_timestamp() + interval '1 hour'),
    attempts integer NOT NULL DEFAULT 0,
    smtp_attempts integer NOT NULL DEFAULT 0,
    claim_token uuid,
    lease_until timestamptz
);

CREATE INDEX scheduled_task_emails_pending ON scheduled_task_emails(next_attempt_at, run_id) WHERE status='pending';
CREATE INDEX scheduled_task_emails_recovery ON scheduled_task_emails(lease_until, run_id) WHERE status IN ('preparing', 'sending');
