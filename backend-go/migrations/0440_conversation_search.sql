CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;

CREATE INDEX conversation_messages_search_idx
  ON conversation_messages USING gin (content public.gin_trgm_ops);

CREATE INDEX conversations_title_search_idx
  ON conversations USING gin (title public.gin_trgm_ops);
