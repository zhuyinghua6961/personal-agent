ALTER TABLE account_invitations DROP CONSTRAINT account_invitations_status_check;
ALTER TABLE account_invitations ADD CHECK (status IN ('pending', 'sent', 'accepted', 'expired', 'failed', 'cancelled'));

WITH cancelled AS (
  UPDATE account_invitations SET status = 'cancelled', lease_token = NULL, lease_expires_at = NULL
  WHERE status = 'pending' RETURNING id
)
INSERT INTO admin_audit_events (actor_id, action, target_id, result, request_id, changes)
SELECT 'system', 'account.invitation.cancelled', id::text, 'success', 'migration:0050',
  '{"from":"pending","to":"cancelled"}'::jsonb FROM cancelled;

CREATE TABLE account_mail_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  settings jsonb NOT NULL,
  secret_ref text NOT NULL DEFAULT ''
);

CREATE TABLE account_email_codes (
  purpose text NOT NULL CHECK (purpose IN ('register', 'login', 'change', 'reset')),
  recipient bytea NOT NULL,
  subject text NOT NULL,
  digest bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (purpose, recipient)
);
CREATE INDEX account_email_codes_expiry ON account_email_codes (expires_at);

CREATE TABLE account_email_limits (
  scope text NOT NULL,
  identifier bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  used integer NOT NULL,
  PRIMARY KEY (scope, identifier)
);
CREATE INDEX account_email_limits_expiry ON account_email_limits (expires_at);

CREATE TABLE account_session_revocations (
  subject text PRIMARY KEY,
  issued_through bigint NOT NULL,
  logout_pending boolean NOT NULL,
  retry_at timestamptz NOT NULL
);
CREATE INDEX account_session_revocations_retry ON account_session_revocations (retry_at) WHERE logout_pending;
