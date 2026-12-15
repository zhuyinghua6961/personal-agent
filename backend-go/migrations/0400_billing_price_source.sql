ALTER TABLE billing_synced_model_prices ADD COLUMN selected_source jsonb;

CREATE UNIQUE INDEX billing_synced_model_prices_choice
    ON billing_synced_model_prices ((status->>'choiceId'))
    WHERE status ? 'choiceId';
