ALTER TABLE conversation_turn_steps ADD COLUMN activity jsonb;

-- Keep archived SSE replays aligned with the public conversation snapshot.
UPDATE conversation_account_events
SET payload = jsonb_set(payload, '{step}',
    (SELECT item - ARRAY['modelId','providerId','summary']
        || CASE WHEN item->>'kind' IN ('reasoning','retry') THEN jsonb_build_object('summary',item->'summary') ELSE '{}'::jsonb END
        || CASE WHEN item->>'providerId'='builtin-deepseek' THEN jsonb_build_object('providerId','builtin-deepseek') ELSE '{}'::jsonb END FROM (SELECT payload->'step' AS item) source))
WHERE event_type='turn.step' AND jsonb_typeof(payload->'step')='object';

UPDATE conversation_account_events
SET payload = jsonb_set(payload, '{steps}',
    (SELECT COALESCE(jsonb_agg((item - ARRAY['modelId','providerId','summary']
        || CASE WHEN item->>'kind' IN ('reasoning','retry') THEN jsonb_build_object('summary',item->'summary') ELSE '{}'::jsonb END
        || CASE WHEN item->>'providerId'='builtin-deepseek' THEN jsonb_build_object('providerId','builtin-deepseek') ELSE '{}'::jsonb END) ORDER BY ord), '[]'::jsonb)
     FROM jsonb_array_elements(payload->'steps') WITH ORDINALITY AS steps(item,ord)))
WHERE event_type IN ('turn.completed','turn.failed') AND jsonb_typeof(payload->'steps')='array';
