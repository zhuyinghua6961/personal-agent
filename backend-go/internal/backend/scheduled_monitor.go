package backend

import (
	"encoding/json"
	"os"
)

func (s *Service) scheduledWorkMonitor(r *request) error {
	var result json.RawMessage
	err := s.db.QueryRow(r.Context(), `SELECT json_build_object(
   'outbox',COALESCE((SELECT json_agg(o ORDER BY o.topic) FROM (
     SELECT topic,count(*) FILTER (WHERE published_at IS NULL) AS pending,
     min(available_at) FILTER (WHERE published_at IS NULL) AS "oldestPendingAt"
     FROM message_outbox GROUP BY topic) o),'[]'::json),
   'states',COALESCE((SELECT json_object_agg(status, count) FROM (
     SELECT status,count(*) FROM scheduled_task_runs GROUP BY status) counts),'{}'::json),
   'enabled',$1::boolean)`, os.Getenv("SCHEDULED_TASKS_ENABLED") == "true").Scan(&result)
	if err != nil {
		return err
	}
	return r.json(200, result)
}
