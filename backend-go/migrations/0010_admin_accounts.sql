CREATE TABLE account_invitations (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'accepted', 'expired', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  provider_invitation_id text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_expires_at timestamptz
);

CREATE UNIQUE INDEX account_invitations_open_email ON account_invitations (lower(email))
  WHERE status IN ('pending', 'sent');
CREATE INDEX account_invitations_due ON account_invitations (next_attempt_at, id)
  WHERE status IN ('pending', 'sent');

CREATE TABLE admin_audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id text NOT NULL,
  action text NOT NULL,
  target_id text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  result text NOT NULL CHECK (result IN ('success', 'failure')),
  request_id text NOT NULL,
  changes jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(changes) = 'object'),
  reason text CHECK (length(reason) <= 500)
);

CREATE INDEX admin_audit_events_time ON admin_audit_events (created_at DESC, id DESC);
CREATE INDEX admin_audit_events_actor ON admin_audit_events (actor_id, created_at DESC, id DESC);
CREATE INDEX admin_audit_events_action ON admin_audit_events (action, created_at DESC, id DESC);
CREATE INDEX admin_audit_events_target ON admin_audit_events (target_id, created_at DESC, id DESC);

CREATE FUNCTION reject_admin_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'admin audit events are append-only';
END;
$$;

CREATE TRIGGER admin_audit_events_append_only BEFORE UPDATE OR DELETE OR TRUNCATE
  ON admin_audit_events FOR EACH STATEMENT EXECUTE FUNCTION reject_admin_audit_mutation();
