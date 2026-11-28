CREATE TABLE model_config_draft (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  revision integer NOT NULL CHECK (revision > 0),
  providers jsonb NOT NULL CHECK (jsonb_typeof(providers) = 'array')
);

CREATE TABLE model_config_versions (
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  id uuid PRIMARY KEY,
  providers jsonb NOT NULL CHECK (jsonb_typeof(providers) = 'array'),
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  published_by text NOT NULL,
  reason text NOT NULL,
  rollback_of uuid REFERENCES model_config_versions(id)
);

CREATE TABLE model_config_active (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version_id uuid NOT NULL REFERENCES model_config_versions(id)
);

CREATE FUNCTION reject_model_config_version_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'model configuration versions are immutable';
END;
$$;

CREATE TRIGGER model_config_versions_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
  ON model_config_versions FOR EACH STATEMENT EXECUTE FUNCTION reject_model_config_version_mutation();
