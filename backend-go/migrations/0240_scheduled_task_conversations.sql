ALTER TABLE scheduled_tasks RENAME COLUMN destination_id TO conversation_id;
ALTER TABLE scheduled_tasks ALTER COLUMN conversation_id DROP NOT NULL;
ALTER TABLE scheduled_tasks DROP COLUMN execution_id;

-- Queued runs now execute directly. Runs already admitted to the old worker
-- still use their original delivery snapshot and keep their historical links.
UPDATE scheduled_task_runs
SET snapshot = snapshot - 'destinationConversationId'
WHERE status = 'queued' AND turn_id IS NULL AND snapshot ? 'destinationConversationId';
