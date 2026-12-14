UPDATE billing_price_sync_settings
SET config = jsonb_build_object('hours', config->'hours', 'automatic', config->'automatic'),
    revision = revision + 1, lease_id = NULL, lease_until = NULL;

UPDATE billing_price_sync_runs SET finished_at = clock_timestamp(), failure = 'INTERRUPTED'
WHERE finished_at IS NULL;

ALTER TABLE billing_price_sync_runs ADD COLUMN automatic_pricing boolean NOT NULL DEFAULT false;

CREATE TABLE billing_synced_model_prices (
    model_id text NOT NULL,
    upstream_model text NOT NULL,
    provider_url text NOT NULL,
    usage_supported boolean NOT NULL,
    status jsonb NOT NULL,
    PRIMARY KEY (model_id, upstream_model, provider_url, usage_supported)
);
