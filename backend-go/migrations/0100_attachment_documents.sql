CREATE TABLE attachment_documents (
    attachment_id uuid PRIMARY KEY REFERENCES conversation_files (object_id) ON DELETE CASCADE,
    status text NOT NULL CHECK (status IN ('queued', 'parsing', 'ready', 'failed')),
    enqueued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    lease_token uuid,
    lease_until timestamptz,
    error_code text,
    page_count integer CHECK (page_count > 0),
    segment_count integer CHECK (segment_count > 0),
    CHECK ((status = 'parsing') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
    CHECK ((status = 'failed') = (error_code IS NOT NULL)),
    CHECK ((status = 'ready') = (segment_count IS NOT NULL))
);

CREATE INDEX attachment_documents_queue_idx ON attachment_documents (enqueued_at, attachment_id) WHERE status = 'queued';
CREATE INDEX attachment_documents_lease_idx ON attachment_documents (lease_until) WHERE status = 'parsing';

CREATE TABLE attachment_document_segments (
    attachment_id uuid NOT NULL REFERENCES attachment_documents (attachment_id) ON DELETE CASCADE,
    ordinal integer NOT NULL CHECK (ordinal > 0),
    source_id text NOT NULL,
    page integer CHECK (page > 0),
    line_start integer CHECK (line_start > 0),
    line_end integer CHECK (line_end >= line_start),
    content text NOT NULL CHECK (length(content) > 0),
    PRIMARY KEY (attachment_id, ordinal),
    UNIQUE (attachment_id, source_id),
    CHECK ((page IS NOT NULL AND line_start IS NULL AND line_end IS NULL)
        OR (page IS NULL AND line_start IS NOT NULL AND line_end IS NOT NULL))
);

CREATE INDEX attachment_document_segments_page_idx ON attachment_document_segments (attachment_id, page, ordinal)
    WHERE page IS NOT NULL;
