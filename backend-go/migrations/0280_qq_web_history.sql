ALTER TABLE im_consents ADD COLUMN web_granted boolean NOT NULL DEFAULT false;
ALTER TABLE im_consents ADD COLUMN web_event_time timestamptz;
CREATE INDEX im_chats_instance_idx ON im_chats(instance_id, id);
ALTER TABLE im_jobs ADD COLUMN delivered_at timestamptz;
