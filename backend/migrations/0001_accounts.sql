CREATE TABLE accounts (
    id text PRIMARY KEY CHECK (length(btrim(id)) > 0),
    email text,
    role text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'operator', 'owner')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    last_login_at timestamptz
);
