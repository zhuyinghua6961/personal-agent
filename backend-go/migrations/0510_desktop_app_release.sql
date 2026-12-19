CREATE TABLE desktop_app_release (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    draft jsonb,
    published jsonb,
    published_at timestamptz,
    CHECK ((published IS NULL) = (published_at IS NULL))
);

INSERT INTO desktop_app_release DEFAULT VALUES;
