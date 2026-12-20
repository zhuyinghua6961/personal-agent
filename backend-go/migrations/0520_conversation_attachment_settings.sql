CREATE TABLE conversation_attachment_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    upload_limit integer NOT NULL DEFAULT 24 CHECK (upload_limit > 0),
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0)
);

INSERT INTO conversation_attachment_settings DEFAULT VALUES;
