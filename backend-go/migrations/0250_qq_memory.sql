CREATE TABLE im_instances (
    id uuid PRIMARY KEY,
    binding_key bytea NOT NULL,
    notice_key bytea NOT NULL,
    notice_version text NOT NULL,
    accept_after timestamptz
);

CREATE TABLE im_chats (
    id uuid PRIMARY KEY,
    instance_id uuid NOT NULL REFERENCES im_instances(id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('direct', 'group')),
    peer_key bytea NOT NULL CHECK (octet_length(peer_key) = 32),
    UNIQUE (instance_id, kind, peer_key)
);

CREATE TABLE im_consents (
    chat_id uuid NOT NULL REFERENCES im_chats(id) ON DELETE CASCADE,
    sender_key bytea NOT NULL CHECK (octet_length(sender_key) = 32),
    notice_version text NOT NULL,
    granted boolean NOT NULL,
    event_time timestamptz NOT NULL,
    PRIMARY KEY (chat_id, sender_key)
);

CREATE SEQUENCE im_visible_position;
CREATE TABLE im_events (
    chat_id uuid NOT NULL REFERENCES im_chats(id) ON DELETE CASCADE,
    message_key bytea NOT NULL CHECK (octet_length(message_key) = 32),
    position bigint NOT NULL DEFAULT nextval('im_visible_position'),
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (chat_id, message_key),
    UNIQUE (chat_id, position)
);
CREATE INDEX im_events_expiration_idx ON im_events(expires_at);

CREATE TABLE im_jobs (
    id uuid PRIMARY KEY,
    chat_id uuid NOT NULL,
    trigger_position bigint NOT NULL,
    kind text NOT NULL CHECK (kind IN ('chat', 'control', 'memory')),
    state text NOT NULL CHECK (state IN ('queued', 'ready', 'sending', 'sent', 'failed', 'unknown')),
    request bytea NOT NULL,
    response bytea,
    visible_position bigint,
    deadline timestamptz NOT NULL,
    sending_since timestamptz,
    FOREIGN KEY (chat_id, trigger_position) REFERENCES im_events(chat_id, position) ON DELETE CASCADE,
    UNIQUE (chat_id, trigger_position),
    CHECK ((state='sending') = (sending_since IS NOT NULL)),
    CHECK ((state='sent' AND kind='chat') = (visible_position IS NOT NULL))
);
CREATE INDEX im_jobs_pending_idx ON im_jobs (chat_id, trigger_position)
    WHERE state IN ('queued','ready','sending');
CREATE INDEX im_jobs_visible_idx ON im_jobs (chat_id, visible_position)
    WHERE visible_position IS NOT NULL;

CREATE TABLE im_memory_topics (
    chat_id uuid NOT NULL REFERENCES im_chats(id) ON DELETE CASCADE,
    id uuid NOT NULL,
    author_key bytea NOT NULL CHECK (octet_length(author_key) = 32),
    heading bytea NOT NULL,
    PRIMARY KEY (chat_id, id)
);
CREATE TABLE im_memory_revisions (
    chat_id uuid NOT NULL,
    topic_id uuid NOT NULL,
    source_position bigint NOT NULL,
    author_key bytea NOT NULL CHECK (octet_length(author_key) = 32),
    markdown bytea NOT NULL,
    PRIMARY KEY (chat_id, topic_id, source_position),
    FOREIGN KEY (chat_id, topic_id) REFERENCES im_memory_topics(chat_id, id) ON DELETE CASCADE
);

ALTER TABLE message_outbox DROP CONSTRAINT message_outbox_topic_check;
ALTER TABLE message_outbox ADD CONSTRAINT message_outbox_topic_check CHECK (
    topic IN ('conversation.interactive','conversation.scheduled','schedule.run','result.conversation')
    OR topic ~ '^im[.]qq[.][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
);
