ALTER TABLE conversation_turns ADD COLUMN agent_deadline_at timestamptz;
ALTER TABLE conversation_turns ADD COLUMN agent_lease_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE conversation_turns ADD CONSTRAINT conversation_turn_agent_lease
    CHECK ((agent_deadline_at IS NULL AND agent_lease_generation = 0)
        OR (agent_deadline_at IS NOT NULL AND agent_lease_generation > 0));

CREATE TABLE agent_sessions (
    id uuid PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (conversation_id, id),
    UNIQUE (conversation_id, name)
);

CREATE TABLE agent_tasks (
    id uuid PRIMARY KEY,
    session_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    turn_id uuid NOT NULL,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    status text NOT NULL CHECK (status IN ('queued','running','stopping','completed','failed','interrupted')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (conversation_id, session_id) REFERENCES agent_sessions(conversation_id,id) ON DELETE CASCADE,
    FOREIGN KEY (conversation_id, turn_id) REFERENCES conversation_turns(conversation_id,id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX agent_tasks_active_session ON agent_tasks(session_id)
    WHERE status IN ('queued','running','stopping');
CREATE INDEX agent_tasks_active_conversation ON agent_tasks(conversation_id)
    WHERE status IN ('queued','running','stopping');
CREATE INDEX agent_tasks_turn ON agent_tasks(turn_id, queued_at, id);
CREATE INDEX agent_tasks_session_history ON agent_tasks(session_id, created_at, id);

CREATE TABLE agent_task_versions (
    task_id uuid NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
    version integer NOT NULL CHECK (version > 0),
    spec jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
    PRIMARY KEY (task_id, version)
);

CREATE TABLE agent_task_attempts (
    id uuid PRIMARY KEY,
    task_id uuid NOT NULL,
    version integer NOT NULL,
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    dispatched_at timestamptz,
    finished_at timestamptz,
    outcome text CHECK (outcome IN ('completed','failed','interrupted','superseded')),
    report jsonb,
    error_code text,
    CHECK ((finished_at IS NULL) = (outcome IS NULL)),
    CHECK ((report IS NOT NULL) = (outcome IS NOT DISTINCT FROM 'completed')),
    FOREIGN KEY (task_id, version) REFERENCES agent_task_versions(task_id,version) ON DELETE CASCADE
);

CREATE UNIQUE INDEX agent_task_attempts_active ON agent_task_attempts(task_id)
    WHERE finished_at IS NULL;

CREATE TABLE agent_commands (
    turn_id uuid NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE,
    id uuid NOT NULL,
    request jsonb NOT NULL,
    result jsonb NOT NULL,
    PRIMARY KEY (turn_id,id)
);

CREATE TABLE agent_task_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    task_id uuid NOT NULL,
    version integer NOT NULL,
    kind text NOT NULL,
    data jsonb NOT NULL,
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (task_id, version) REFERENCES agent_task_versions(task_id,version) ON DELETE CASCADE
);

CREATE INDEX agent_task_events_task ON agent_task_events(task_id,id);
