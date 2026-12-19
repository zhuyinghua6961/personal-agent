CREATE TABLE admin_feature_settings (
    key text PRIMARY KEY CHECK (key IN ('scheduled_tasks','scheduled_task_email','chat_follow_ups','document_exports','table_transform','account_self_service')),
    enabled boolean,
    revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by text,
    CHECK ((enabled IS NULL) = (revision = 0))
);

INSERT INTO admin_feature_settings (key) VALUES
    ('scheduled_tasks'), ('scheduled_task_email'), ('chat_follow_ups'),
    ('document_exports'), ('table_transform'), ('account_self_service');

ALTER TABLE account_email_codes ADD COLUMN feature_revision integer NOT NULL DEFAULT 0 CHECK (feature_revision >= 0);

CREATE TABLE feature_role_readiness (
    role text PRIMARY KEY,
    ready_until timestamptz NOT NULL
);
