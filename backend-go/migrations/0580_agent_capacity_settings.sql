CREATE TABLE agent_capacity_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    active_limit integer NOT NULL DEFAULT 5 CHECK (active_limit > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
);

INSERT INTO agent_capacity_settings DEFAULT VALUES;
