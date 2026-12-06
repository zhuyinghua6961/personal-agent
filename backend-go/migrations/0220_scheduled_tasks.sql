ALTER TABLE conversations ADD COLUMN scheduled_execution boolean NOT NULL DEFAULT false;

CREATE TABLE scheduled_tasks (
    id uuid PRIMARY KEY,
    account_id text NOT NULL REFERENCES accounts(id),
    name text NOT NULL,
    instruction text NOT NULL,
    spec jsonb NOT NULL,
    model_id text NOT NULL,
    destination_id uuid NOT NULL REFERENCES conversations(id),
    execution_id uuid NOT NULL UNIQUE REFERENCES conversations(id),
    state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','completed','failed','deleted')),
    revision bigint NOT NULL DEFAULT 1,
    next_at timestamptz,
    creation_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (account_id,creation_key)
);
CREATE INDEX scheduled_tasks_due ON scheduled_tasks(next_at,id) WHERE state='active' AND next_at IS NOT NULL;

CREATE TABLE scheduled_task_runs (
    id uuid PRIMARY KEY,
    task_id uuid NOT NULL REFERENCES scheduled_tasks(id),
    trigger text NOT NULL CHECK(trigger IN ('scheduled','manual','retry')),
    scheduled_at timestamptz,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    deadline_at timestamptz NOT NULL,
    idempotency_key text NOT NULL,
    snapshot jsonb NOT NULL,
    status text NOT NULL CHECK(status IN ('queued','ready','running','succeeded','failed','skipped','cancelled')),
    turn_id uuid UNIQUE REFERENCES conversation_turns(id),
    started_at timestamptz,
    finished_at timestamptz,
    error_code text,
    retry_of uuid REFERENCES scheduled_task_runs(id),
    UNIQUE (task_id,idempotency_key)
);
CREATE UNIQUE INDEX scheduled_task_runs_slot ON scheduled_task_runs(task_id,scheduled_at) WHERE trigger='scheduled';
CREATE UNIQUE INDEX scheduled_task_runs_active ON scheduled_task_runs(task_id) WHERE status IN ('queued','ready','running');
CREATE INDEX scheduled_task_runs_history ON scheduled_task_runs(task_id,requested_at DESC,id);

CREATE TABLE task_run_deliveries (
    run_id uuid PRIMARY KEY REFERENCES scheduled_task_runs(id),
    destination_id uuid NOT NULL REFERENCES conversations(id),
    status text NOT NULL CHECK(status IN ('pending','delivered','failed')),
    delivered_at timestamptz,
    position bigint UNIQUE,
    error_code text
);
CREATE INDEX task_run_deliveries_destination ON task_run_deliveries(destination_id,position) WHERE status='delivered';
