ALTER TABLE accounts
    ADD COLUMN login_name text CHECK (login_name <> '' AND login_name = lower(login_name)),
    ADD COLUMN email_verified boolean NOT NULL DEFAULT false,
    ADD COLUMN password_credential jsonb,
    ADD COLUMN session_epoch bigint NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX accounts_login_name ON accounts (login_name) WHERE login_name IS NOT NULL;
CREATE UNIQUE INDEX accounts_verified_email ON accounts (lower(btrim(email))) WHERE email_verified;
