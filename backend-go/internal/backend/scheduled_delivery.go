package backend

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func (s *Service) deliverTaskRun(ctx context.Context, id string) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var accountID, destination, status, messageID, turnID string
		err := tx.QueryRow(ctx, `SELECT t.account_id,d.destination_id,d.status,turn.assistant_message_id,turn.id FROM task_run_deliveries d
   JOIN scheduled_task_runs r ON r.id=d.run_id JOIN scheduled_tasks t ON t.id=r.task_id
   JOIN conversation_turns turn ON turn.id=r.turn_id
   WHERE d.run_id=$1 FOR UPDATE OF d`, id).Scan(&accountID, &destination, &status, &messageID, &turnID)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && status != "pending" {
			return nil
		}
		if err != nil {
			return err
		}
		account, err := accountByID(ctx, tx, accountID, false)
		if err != nil {
			return err
		}
		target, err := ownedConversation(ctx, tx, accountID, destination, true)
		if errors.Is(err, conversationMissing) || err == nil && (target.Archived || account.Status != "active") {
			_, err = tx.Exec(ctx, "UPDATE task_run_deliveries SET status='failed',error_code='DESTINATION_UNAVAILABLE' WHERE run_id=$1", id)
			return err
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE task_run_deliveries SET status='delivered',error_code=NULL,
   position=nextval('conversation_messages_position_seq'),delivered_at=clock_timestamp() WHERE run_id=$1`, id)
		if err != nil {
			return err
		}
		at, err := touchConversation(ctx, tx, destination, messageID)
		if err != nil {
			return err
		}
		if err := finishTurnMetering(ctx, tx, &turn{turnIDs: turnIDs{TurnID: turnID, AssistantID: messageID}}, nil); err != nil {
			return err
		}
		return appendEvent(ctx, tx, accountID, "conversation.task_result_added", object{"conversationId": destination, "runId": id, "assistantMessageId": messageID, "updatedAt": at})
	})
}

func (s *Service) redeliverTaskRun(r *request) error {
	id, taskID := r.param("runId"), r.param("id")
	if !uuidPattern.MatchString(id) || !uuidPattern.MatchString(taskID) {
		return taskMissing
	}
	ctx := r.Context()
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE task_run_deliveries d SET status='pending',error_code=NULL
   FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id=r.task_id
   WHERE d.run_id=r.id AND d.run_id=$1 AND t.id=$2 AND t.account_id=$3 AND d.status='failed'`, id, taskID, r.account.ID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return taskMissing
		}
		_, err = tx.Exec(ctx, `UPDATE message_outbox SET published_at=NULL,claimed_until=NULL,generation=generation+1,
   available_at=clock_timestamp() WHERE topic=$1 AND aggregate_id=$2`, scheduledDeliveryTopic, id)
		return err
	})
	if err != nil {
		return err
	}
	return r.json(202, object{"runId": id})
}

func (s *Service) cancelTaskRun(r *request) error {
	id := r.param("runId")
	if !uuidPattern.MatchString(id) {
		return taskMissing
	}
	ctx := r.Context()
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		task, err := s.taskForUpdate(r, tx)
		if err != nil {
			return err
		}
		run, err := lockTaskRun(ctx, tx, id)
		if errors.Is(err, pgx.ErrNoRows) || err == nil && run.TaskID != task.ID {
			return taskMissing
		}
		if err != nil {
			return err
		}
		switch run.Status {
		case "queued", "ready":
			return cancelQueuedTaskTurn(ctx, tx, task, run, "cancelled", turnCancelled.Code)
		case "running":
			t, err := selectTurn(ctx, tx, "WHERE t.id=$1 AND t.status='generating' FOR UPDATE OF t", run.Turn)
			if err != nil || t == nil {
				return err
			}
			return finishLocked(ctx, tx, t, turnCancelled)
		default:
			return nil
		}
	})
	if err != nil {
		return err
	}
	return r.json(200, object{"runId": id})
}

func recoverScheduledWork(ctx context.Context, db *pgxpool.Pool) error {
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		setting, err := readFeature(ctx, tx, featureScheduled, true)
		if err != nil {
			return err
		}
		// Re-arm lost broker wakeups without waking paused execution work.
		_, err = tx.Exec(ctx, `WITH pending AS (
		   SELECT o.id FROM message_outbox o
		   LEFT JOIN scheduled_task_runs r ON o.topic='schedule.run' AND r.id=o.aggregate_id
		   LEFT JOIN conversation_turns t ON o.topic='conversation.scheduled' AND t.id=o.aggregate_id
		   LEFT JOIN task_run_deliveries d ON o.topic='result.conversation' AND d.run_id=o.aggregate_id
		   WHERE o.published_at<=clock_timestamp()-interval '60 seconds'
		   AND ($1 AND (r.status='queued' OR t.status='queued') OR d.status='pending')
		   ORDER BY o.published_at LIMIT 50 FOR UPDATE OF o SKIP LOCKED
		  ) UPDATE message_outbox o SET published_at=NULL,claimed_until=NULL,generation=generation+1,
		  available_at=clock_timestamp() FROM pending WHERE pending.id=o.id`, setting.Enabled)
		return err
	}); err != nil {
		return err
	}
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		var id string
		err := tx.QueryRow(ctx, `SELECT id FROM scheduled_task_runs WHERE status IN ('queued','ready')
		  AND deadline_at<=clock_timestamp() ORDER BY deadline_at LIMIT 1`).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		task, err := lockTaskForRun(ctx, tx, id)
		if err != nil {
			return err
		}
		run, err := lockTaskRun(ctx, tx, id)
		if err != nil || !oneOf(run.Status, "queued", "ready") {
			return err
		}
		return cancelQueuedTaskTurn(ctx, tx, task, run, "skipped", "START_DEADLINE_EXPIRED")
	}); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		var id string
		err := tx.QueryRow(ctx, `SELECT id FROM conversation_turns WHERE dispatch_kind='scheduled' AND status='generating'
   AND lease_expires_at<=clock_timestamp() ORDER BY lease_expires_at LIMIT 1`).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := lockScheduledTurnTask(ctx, tx, id); err != nil {
			return err
		}
		t, err := selectTurn(ctx, tx, "WHERE t.id=$1 AND t.status='generating' AND lease_expires_at<=clock_timestamp() FOR UPDATE OF t", id)
		if err != nil || t == nil {
			return err
		}
		return finishLocked(ctx, tx, t, generationInterrupted)
	})
}

// Scheduled state changes always lock task before turn. The status predicate on
// the turn keeps a cancelled or expired execution from writing a late answer.
func lockScheduledTurnTask(ctx context.Context, tx pgx.Tx, id string) error {
	var taskID string
	return tx.QueryRow(ctx, `SELECT t.id FROM scheduled_tasks t JOIN scheduled_task_runs r ON r.task_id=t.id
  WHERE r.turn_id=$1 FOR UPDATE OF t`, id).Scan(&taskID)
}
