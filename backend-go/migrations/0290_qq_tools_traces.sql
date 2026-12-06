ALTER TABLE im_consents ADD COLUMN tools_granted boolean NOT NULL DEFAULT false;
ALTER TABLE im_consents ADD COLUMN tools_event_time timestamptz;
ALTER TABLE im_jobs ADD COLUMN execution jsonb;
CREATE INDEX im_jobs_trace_idx ON im_jobs (deadline DESC,id DESC) WHERE kind='chat';

ALTER TABLE model_calls ADD COLUMN channel text NOT NULL DEFAULT 'unknown'
    CHECK (channel IN ('unknown','web','qq'));
UPDATE model_calls SET channel='web' WHERE turn_id IS NOT NULL;
ALTER TABLE model_calls ADD COLUMN im_job_id uuid REFERENCES im_jobs(id) ON DELETE SET NULL;
CREATE INDEX model_calls_im_job_idx ON model_calls(im_job_id) WHERE im_job_id IS NOT NULL;
CREATE INDEX model_calls_channel_idx ON model_calls(channel,started_at DESC);
ALTER TABLE model_calls ADD COLUMN qq_account_id text REFERENCES accounts(id) ON DELETE SET NULL;
ALTER TABLE model_calls ADD COLUMN qq_session_id uuid;
CREATE INDEX model_calls_qq_account_idx ON model_calls(qq_account_id,started_at DESC) WHERE qq_account_id IS NOT NULL;
