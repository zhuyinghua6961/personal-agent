CREATE TABLE cloud_projects (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts(id),
    name text NOT NULL,
    instructions text NOT NULL DEFAULT '',
    archived boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 1,
    create_key text NOT NULL,
    create_payload jsonb NOT NULL,
    UNIQUE (account_id, id),
    UNIQUE (account_id, create_key)
);

ALTER TABLE conversations
    ADD COLUMN project_id uuid,
    ADD COLUMN project_reference_enabled boolean NOT NULL DEFAULT true,
    ADD COLUMN initial_project_id uuid,
    ADD FOREIGN KEY (account_id, project_id) REFERENCES cloud_projects(account_id, id),
    ADD CHECK (NOT scheduled_execution OR project_id IS NULL);

CREATE INDEX conversations_project_idx ON conversations (account_id, project_id)
    WHERE project_id IS NOT NULL;

CREATE TABLE cloud_project_memories (
    id uuid PRIMARY KEY,
    account_id text NOT NULL,
    project_id uuid NOT NULL,
    content text NOT NULL,
    source_message_id uuid REFERENCES conversation_messages(id),
    source_conversation_id uuid REFERENCES conversations(id),
    inactive boolean NOT NULL DEFAULT false,
    deleted boolean NOT NULL DEFAULT false,
    revision bigint NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    create_key text NOT NULL,
    create_payload jsonb NOT NULL,
    UNIQUE (project_id, create_key),
    FOREIGN KEY (account_id, project_id) REFERENCES cloud_projects(account_id, id),
    CHECK ((source_conversation_id IS NULL) = (source_message_id IS NULL))
);

CREATE INDEX cloud_project_memories_project_idx ON cloud_project_memories (project_id, updated_at DESC, id);
CREATE INDEX cloud_project_memories_source_idx ON cloud_project_memories (source_conversation_id)
    WHERE NOT inactive AND source_conversation_id IS NOT NULL;

ALTER TABLE conversation_turns ADD COLUMN project_sources jsonb;
