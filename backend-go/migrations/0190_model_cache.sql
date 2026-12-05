ALTER TABLE conversation_turns ADD COLUMN submitted_messages jsonb
    CHECK (submitted_messages IS NULL OR jsonb_typeof(submitted_messages) = 'array');

CREATE TABLE model_calls (
    id uuid PRIMARY KEY,
    turn_id uuid REFERENCES conversation_turns (id) ON DELETE SET NULL,
    request_id text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    model_id text NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('answer','intent','summary','vision','ocr','title')),
    status text NOT NULL CHECK (status IN ('completed','failed','timeout','cancelled')),
    started_at timestamptz NOT NULL,
    duration_ms integer CHECK (duration_ms >= 0),
    first_token_ms integer CHECK (first_token_ms BETWEEN 0 AND duration_ms),
    input_tokens integer CHECK (input_tokens >= 0),
    output_tokens integer CHECK (output_tokens >= 0),
    cache_hit_tokens integer CHECK (cache_hit_tokens BETWEEN 0 AND input_tokens),
    cache_miss_tokens integer CHECK (cache_miss_tokens BETWEEN 0 AND input_tokens),
    cache_write_tokens integer CHECK (cache_write_tokens >= 0),
    cost_usd numeric,
    savings_usd numeric,
    historical boolean NOT NULL DEFAULT false
);

CREATE INDEX model_calls_date_idx ON model_calls (started_at DESC, id DESC);
CREATE INDEX model_calls_route_idx ON model_calls (provider, model, purpose, started_at DESC);

INSERT INTO model_calls (id,turn_id,request_id,provider,model,model_id,purpose,status,started_at,input_tokens,output_tokens,historical)
SELECT t.id,t.id,t.request_id,split_part(t.model_id,'/',1),
    COALESCE(NULLIF(t.context_budget->>'upstreamModel',''),split_part(t.model_id,'/',2)),t.model_id,
    'answer',t.status,COALESCE(s.started_at,t.queued_at),
    (t.context_budget->>'inputTokensActual')::integer,
    CASE WHEN t.context_budget->>'outputTokensActual' ~ '^[0-9]{1,9}$' THEN (t.context_budget->>'outputTokensActual')::integer END,
    true
FROM conversation_turns t
LEFT JOIN conversation_turn_steps s ON s.turn_id=t.id AND s.step_key='model'
WHERE t.status IN ('completed','failed') AND t.context_budget->>'inputTokensActual' ~ '^[0-9]{1,9}$';
