CREATE TABLE marketplace_skills (
    id uuid PRIMARY KEY,
    owner_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    version text NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    input_hint text NOT NULL,
    instructions text NOT NULL,
    published_at timestamptz
);

CREATE INDEX marketplace_skills_published_idx
    ON marketplace_skills (published_at DESC, id) WHERE published_at IS NOT NULL;

CREATE TABLE account_skill_states (
    account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    skill_id text NOT NULL,
    state text NOT NULL CHECK (state IN ('enabled', 'disabled', 'removed')),
    PRIMARY KEY (account_id, skill_id)
);

ALTER TABLE conversation_turns ADD COLUMN named_skill_id text;
