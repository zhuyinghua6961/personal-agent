package backend

import "encoding/json"

func (s *Service) scheduledWorkMonitor(r *request) error {
	ctx := r.Context()
	scheduled, err := scheduledEnabled(ctx, s.db, false)
	if err != nil {
		return err
	}
	email, err := scheduledEmailEnabled(ctx, s.db, false)
	if err != nil {
		return err
	}
	var result json.RawMessage
	err = s.db.QueryRow(r.Context(), `SELECT json_build_object(
   'outbox',COALESCE((SELECT json_agg(o ORDER BY o.topic) FROM (
     SELECT topic,count(*) FILTER (WHERE published_at IS NULL) AS pending,
     min(available_at) FILTER (WHERE published_at IS NULL) AS "oldestPendingAt"
     FROM message_outbox GROUP BY topic) o),'[]'::json),
   'states',COALESCE((SELECT json_object_agg(status, count) FROM (
     SELECT status,count(*) FROM scheduled_task_runs GROUP BY status) counts),'{}'::json),
   'emailStates',COALESCE((SELECT json_object_agg(status,count) FROM (
     SELECT status,count(*) FROM scheduled_task_emails GROUP BY status) counts),'{}'::json),
   'oldestPendingEmailAt',(SELECT min(created_at) FROM scheduled_task_emails WHERE status IN ('pending','preparing','sending')),
   'emailEnabled',$2::boolean,
   'enabled',$1::boolean)`, scheduled, email && scheduled && s.self != nil).Scan(&result)
	if err != nil {
		return err
	}
	return r.json(200, result)
}
