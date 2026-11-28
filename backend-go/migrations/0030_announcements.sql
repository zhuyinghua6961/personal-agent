CREATE TABLE announcements (
  id uuid PRIMARY KEY,
  title text NOT NULL CHECK (btrim(title) <> ''),
  body text NOT NULL CHECK (btrim(body) <> ''),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'withdrawn')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  starts_at timestamptz(3),
  ends_at timestamptz(3),
  created_at timestamptz(3) NOT NULL,
  updated_at timestamptz(3) NOT NULL,
  CHECK ((status = 'draft' AND starts_at IS NULL AND ends_at IS NULL)
    OR (status IN ('published', 'withdrawn') AND starts_at IS NOT NULL)),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);

CREATE INDEX announcements_created_idx ON announcements (created_at DESC, id DESC);
CREATE INDEX announcements_published_idx ON announcements (starts_at DESC, id DESC)
  WHERE status = 'published';

CREATE TABLE announcement_reads (
  account_id text NOT NULL REFERENCES accounts (id),
  announcement_id uuid NOT NULL REFERENCES announcements (id),
  read_at timestamptz(3) NOT NULL,
  PRIMARY KEY (account_id, announcement_id)
);
