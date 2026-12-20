package backend

import (
	"context"
	"errors"
	"log"
	"os"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"personal-agent/backend-go/internal/messaging"
)

const scheduledRunTopic = "schedule.run"
const scheduledConversationTopic = "conversation.scheduled"
const scheduledDeliveryTopic = "result.conversation"
const taskStartWindow = time.Hour

func taskHasActiveRun(ctx context.Context, tx pgx.Tx, id string) (bool, error) {
	var busy bool
	err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM scheduled_task_runs WHERE task_id=$1 AND status IN ('queued','ready','running'))", id).Scan(&busy)
	return busy, err
}

func insertTaskRun(ctx context.Context, tx pgx.Tx, task scheduledTask, trigger string, scheduled *time.Time, key, status string, retry *string) (string, error) {
	id := uuid.NewString()
	_, err := tx.Exec(ctx, `INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_at,deadline_at,idempotency_key,snapshot,status,retry_of,finished_at,error_code)
  VALUES($1,$2,$3,$4,COALESCE($4,clock_timestamp())+interval '1 hour',$5,$6,$7,$8,
   CASE WHEN $7='skipped' THEN clock_timestamp() END,CASE WHEN $7='skipped' THEN 'OVERLAP_OR_EXPIRED' END)`,
		id, task.ID, trigger, scheduled, key, taskSnapshot{taskInput: task.taskInput, EmailNotifications: task.EmailNotifications, SuccessVersion: task.SuccessVersion, FailureVersion: task.FailureVersion}, status, retry)
	if err != nil || status != "queued" {
		return id, err
	}
	return id, messaging.Enqueue(ctx, tx, scheduledRunTopic, id)
}

func scanDueTask(ctx context.Context, db *pgxpool.Pool) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := requireScheduled(ctx, tx, true); err != nil {
			if err == featureUnavailable {
				return nil
			}
			return err
		}
		task, err := scanTask(tx.QueryRow(ctx, "SELECT "+taskColumns+" FROM scheduled_tasks WHERE state='active' AND next_at<=clock_timestamp() ORDER BY next_at,id LIMIT 1 FOR UPDATE SKIP LOCKED"))
		if errors.Is(err, taskMissing) {
			return nil
		}
		if err != nil {
			return err
		}
		var now time.Time
		if err := tx.QueryRow(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
			return err
		}
		at := *task.NextAt
		// Bound catch-up to a single recent occurrence. Recurrence can never get stuck replaying a backlog.
		if task.Schedule.Type != "once" && at.Before(now.Add(-taskStartWindow)) {
			recent, err := task.Schedule.next(now.Add(-taskStartWindow))
			if err != nil {
				return err
			}
			if !recent.IsZero() && !recent.After(now) {
				at = recent
			}
		}
		for range 65 {
			next, err := task.Schedule.next(at)
			if err != nil {
				return err
			}
			if next.IsZero() || next.After(now) {
				break
			}
			if at.Before(now.Add(-taskStartWindow)) {
				break
			}
			at = next
		}
		next, err := task.Schedule.next(now)
		if err != nil {
			return err
		}
		var nextAt *time.Time
		if !next.IsZero() {
			nextAt = &next
		}
		busy, err := taskHasActiveRun(ctx, tx, task.ID)
		if err != nil {
			return err
		}
		status := "queued"
		if busy || at.Add(taskStartWindow).Before(now) {
			status = "skipped"
		}
		var accountActive bool
		if err := tx.QueryRow(ctx, "SELECT status='active' FROM accounts WHERE id=$1", task.AccountID).Scan(&accountActive); err != nil {
			return err
		}
		state := task.State
		if !accountActive {
			status, state = "skipped", "paused"
		} else if task.Schedule.Type == "once" && status == "skipped" {
			state = "failed"
		}
		if _, err := insertTaskRun(ctx, tx, task, "scheduled", &at, "slot:"+at.UTC().Format(time.RFC3339Nano), status, nil); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "UPDATE scheduled_tasks SET next_at=$2,state=$3 WHERE id=$1", task.ID, nextAt, state)
		return err
	})
}

type taskRun struct {
	ID, TaskID, Status, Trigger string
	Turn                        *string
	Deadline                    time.Time
	Input                       taskSnapshot
}

func lockTaskRun(ctx context.Context, tx pgx.Tx, id string) (taskRun, error) {
	var run taskRun
	err := tx.QueryRow(ctx, "SELECT id,task_id,status,trigger,turn_id,deadline_at,snapshot FROM scheduled_task_runs WHERE id=$1 FOR UPDATE", id).
		Scan(&run.ID, &run.TaskID, &run.Status, &run.Trigger, &run.Turn, &run.Deadline, &run.Input)
	return run, err
}

func lockTaskForRun(ctx context.Context, tx pgx.Tx, id string) (scheduledTask, error) {
	return scanTask(tx.QueryRow(ctx, "SELECT "+taskColumns+" FROM scheduled_tasks WHERE id=(SELECT task_id FROM scheduled_task_runs WHERE id=$1) FOR UPDATE", id))
}

func settleTaskRun(ctx context.Context, tx pgx.Tx, task scheduledTask, run taskRun, status, code string) error {
	tag, err := tx.Exec(ctx, "UPDATE scheduled_task_runs SET status=$2,error_code=NULLIF($3,''),finished_at=clock_timestamp() WHERE id=$1 AND status=$4 AND status IN ('queued','ready','running')", run.ID, status, code, run.Status)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	if err := queueTaskEmail(ctx, tx, task, run, status, code); err != nil {
		return err
	}
	if task.Schedule.Type == "once" && run.Trigger == "scheduled" && task.State == "active" && task.NextAt == nil {
		next := "failed"
		if status == "succeeded" {
			next = "completed"
		}
		_, err := tx.Exec(ctx, "UPDATE scheduled_tasks SET state=$2,revision=revision+1 WHERE id=$1", task.ID, next)
		return err
	}
	return nil
}

func usableTaskRun(ctx context.Context, tx pgx.Tx, task scheduledTask, run taskRun) (string, string, error) {
	if task.State == "deleted" || task.State == "paused" && run.Trigger == "scheduled" {
		return "cancelled", "TASK_PAUSED", nil
	}
	var expired, authorized bool
	err := tx.QueryRow(ctx, "SELECT $2 < clock_timestamp(), status='active' FROM accounts WHERE id=$1 FOR SHARE", task.AccountID, run.Deadline).Scan(&expired, &authorized)
	if err != nil {
		return "", "", err
	}
	if !authorized {
		return "cancelled", "ACCOUNT_SUSPENDED", nil
	}
	if expired {
		return "skipped", "START_DEADLINE_EXPIRED", nil
	}
	return "", "", nil
}

func taskConversation(ctx context.Context, tx pgx.Tx, task scheduledTask, title string) (string, error) {
	if task.ConversationID != nil {
		current, err := ownedConversation(ctx, tx, task.AccountID, *task.ConversationID, true)
		if err == nil && !current.Archived {
			return current.ID, nil
		}
		if err != nil && !errors.Is(err, conversationMissing) {
			return "", err
		}
	}
	id := uuid.NewString()
	c, err := scanConversation(tx.QueryRow(ctx, "INSERT INTO conversations (id,account_id,title) VALUES ($1,$2,$3) RETURNING "+conversationColumns,
		id, task.AccountID, title))
	if err != nil {
		return "", err
	}
	if _, err := tx.Exec(ctx, "UPDATE scheduled_tasks SET conversation_id=$2 WHERE id=$1", task.ID, id); err != nil {
		return "", err
	}
	return id, appendEvent(ctx, tx, task.AccountID, "conversation.created", object{"conversation": c})
}

func deferTaskDispatch(ctx context.Context, tx pgx.Tx, id string) error {
	_, err := tx.Exec(ctx, `UPDATE message_outbox SET published_at=NULL,claimed_until=NULL,generation=generation+1,
    available_at=clock_timestamp()+ interval '15 seconds' WHERE topic=$1 AND aggregate_id=$2`, scheduledRunTopic, id)
	return err
}

func (s *Service) dispatchTaskRun(ctx context.Context, id string) error {
	if err := requireScheduled(ctx, s.db, false); err != nil {
		if err == featureUnavailable {
			return nil
		}
		return err
	}
	var draft taskInput
	err := s.db.QueryRow(ctx, `SELECT r.snapshot FROM scheduled_task_runs r JOIN message_outbox o ON o.topic='schedule.run' AND o.aggregate_id=r.id
 WHERE r.id=$1 AND r.status='queued' AND o.available_at<=clock_timestamp()`, id).Scan(&draft)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	submission := turnSubmission{key: "task-run:" + id, model: draft.ModelID, content: draft.Instruction, thinkingMode: "default", timeZone: draft.Schedule.Timezone, dispatchKind: "scheduled", scheduledRunID: id}
	requestID := uuid.NewString()
	config, resolveErr := s.prepareTurn(ctx, requestID, submission)
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := requireScheduled(ctx, tx, true); err != nil {
			if err == featureUnavailable {
				return nil
			}
			return err
		}
		task, err := lockTaskForRun(ctx, tx, id)
		if errors.Is(err, taskMissing) {
			return nil
		}
		if err != nil {
			return err
		}
		run, err := lockTaskRun(ctx, tx, id)
		if err != nil || run.Status != "queued" {
			return err
		}
		var due bool
		if err := tx.QueryRow(ctx, "SELECT available_at<=clock_timestamp() FROM message_outbox WHERE topic=$1 AND aggregate_id=$2",
			scheduledRunTopic, id).Scan(&due); err != nil || !due {
			return err
		}
		status, code, err := usableTaskRun(ctx, tx, task, run)
		if err != nil {
			return err
		}
		if status != "" {
			return settleTaskRun(ctx, tx, task, run, status, code)
		}
		if resolveErr != nil {
			var times int
			if err := tx.QueryRow(ctx, "SELECT attempts FROM message_outbox WHERE topic=$1 AND aggregate_id=$2 FOR UPDATE", scheduledRunTopic, id).Scan(&times); err != nil {
				return err
			}
			if times >= 5 || errors.Is(resolveErr, modelMissing) {
				return settleTaskRun(ctx, tx, task, run, "failed", "SCHEDULED_MODEL_UNAVAILABLE")
			}
			return deferTaskDispatch(ctx, tx, id)
		}
		conversationID, err := taskConversation(ctx, tx, task, run.Input.Name)
		if err != nil {
			return err
		}
		busy, err := conversationTurnActive(ctx, tx, conversationID)
		if err != nil {
			return err
		}
		if busy {
			return deferTaskDispatch(ctx, tx, id)
		}
		ids, err := queueTurn(ctx, tx, task.AccountID, conversationID, requestID, submission, config)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "UPDATE scheduled_task_runs SET status='ready',turn_id=$2 WHERE id=$1", id, ids.TurnID)
		return err
	})
}

func claimScheduledTurn(ctx context.Context, db *pgxpool.Pool, id string, lease time.Duration) (*turn, error) {
	return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (*turn, error) {
		if err := requireScheduled(ctx, tx, true); err != nil {
			if err == featureUnavailable {
				return nil, nil
			}
			return nil, err
		}
		var runID string
		err := tx.QueryRow(ctx, "SELECT id FROM scheduled_task_runs WHERE turn_id=$1", id).Scan(&runID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		task, err := lockTaskForRun(ctx, tx, runID)
		if err != nil {
			return nil, err
		}
		run, err := lockTaskRun(ctx, tx, runID)
		if err != nil || run.Status != "ready" {
			return nil, err
		}
		status, code, err := usableTaskRun(ctx, tx, task, run)
		if err != nil {
			return nil, err
		}
		if status != "" {
			return nil, cancelQueuedTaskTurn(ctx, tx, task, run, status, code)
		}
		t, err := selectTurn(ctx, tx, "WHERE t.id=$1 AND t.status='queued' AND t.dispatch_kind='scheduled' FOR UPDATE OF t", id)
		if err != nil || t == nil {
			return t, err
		}
		if err := startTurn(ctx, tx, t, lease); err != nil {
			return nil, err
		}
		_, err = tx.Exec(ctx, "UPDATE scheduled_task_runs SET status='running',started_at=clock_timestamp() WHERE id=$1", runID)
		return t, err
	})
}

func cancelQueuedTaskTurn(ctx context.Context, tx pgx.Tx, task scheduledTask, run taskRun, status, code string) error {
	if run.Turn != nil {
		t, err := selectTurn(ctx, tx, "WHERE t.id=$1 AND t.status='queued' FOR UPDATE OF t", *run.Turn)
		if err != nil {
			return err
		}
		if t != nil {
			failure := problem(409, code, "定时执行已结束。")
			if _, err := tx.Exec(ctx, "UPDATE conversation_turns SET status='failed',failure_code=$2,failure_message=$3 WHERE id=$1",
				t.TurnID, failure.Code, failure.Message); err != nil {
				return err
			}
			payload := t.event()
			if payload["updatedAt"], err = touchConversation(ctx, tx, t.conversationID, ""); err != nil {
				return err
			}
			payload["error"] = failure
			payload["resultUnread"] = false
			if err := finishTurnMetering(ctx, tx, t, failure); err != nil {
				return err
			}
			if err := appendEvent(ctx, tx, t.accountID, "turn.failed", payload); err != nil {
				return err
			}
		}
	}
	return settleTaskRun(ctx, tx, task, run, status, code)
}

func cancelPendingTaskRuns(ctx context.Context, tx pgx.Tx, task scheduledTask, all bool) error {
	var runID string
	err := tx.QueryRow(ctx, `SELECT id FROM scheduled_task_runs
  WHERE task_id=$1 AND status IN ('queued','ready') AND ($2 OR trigger='scheduled')`, task.ID, all).Scan(&runID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	run, err := lockTaskRun(ctx, tx, runID)
	if err != nil {
		return err
	}
	return cancelQueuedTaskTurn(ctx, tx, task, run, "cancelled", "TASK_PAUSED")
}

func finishScheduledTurn(ctx context.Context, tx pgx.Tx, t *turn, failure *apiError) error {
	if t.dispatchKind != "scheduled" {
		return nil
	}
	var runID string
	if err := tx.QueryRow(ctx, "SELECT id FROM scheduled_task_runs WHERE turn_id=$1", t.TurnID).Scan(&runID); err != nil {
		return err
	}
	task, err := lockTaskForRun(ctx, tx, runID)
	if err != nil {
		return err
	}
	run, err := lockTaskRun(ctx, tx, runID)
	if err != nil || run.Status != "running" {
		return err
	}
	status, code := "succeeded", ""
	if failure != nil {
		status, code = "failed", failure.Code
	}
	if code == billingInsufficient.Code {
		status = "skipped"
	}
	if code == turnCancelled.Code {
		status = "cancelled"
	}
	if err := settleTaskRun(ctx, tx, task, run, status, code); err != nil {
		return err
	}
	if failure != nil {
		return nil
	}
	if run.Input.Destination == nil {
		return finishTurnMetering(ctx, tx, t, nil)
	}
	if _, err := tx.Exec(ctx, "INSERT INTO task_run_deliveries(run_id,destination_id,status) VALUES($1,$2,'pending') ON CONFLICT DO NOTHING", runID, *run.Input.Destination); err != nil {
		return err
	}
	return messaging.Enqueue(ctx, tx, scheduledDeliveryTopic, runID)
}

func (s *Service) MaintainScheduledTasks(ctx context.Context) {
	if !scheduledInfrastructure() {
		return
	}
	url := os.Getenv("RABBITMQ_URL")
	if url == "" {
		log.Print("Scheduled tasks require RABBITMQ_URL")
		return
	}
	var wg sync.WaitGroup
	if s.self != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.maintainTaskEmails(ctx)
		}()
	}
	handlers := map[string]func(context.Context, string) error{scheduledRunTopic: s.dispatchTaskRun, scheduledDeliveryTopic: s.deliverTaskRun}
	for topic, handle := range handlers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			consumeWork(ctx, s.db, url, topic, func(ctx context.Context, work messaging.Work, _ func() error) error {
				if !uuidPattern.MatchString(work.Target) {
					return nil
				}
				return handle(ctx, work.Target)
			})
		}()
	}
	defer wg.Wait()
	for ctx.Err() == nil {
		if err := scanDueTask(ctx, s.db); err != nil && ctx.Err() == nil {
			log.Printf("Scheduler tick failed (%T)", err)
		}
		if err := recoverScheduledWork(ctx, s.db); err != nil && ctx.Err() == nil {
			log.Printf("Scheduled task recovery failed (%T)", err)
		}
		pause(ctx, time.Second)
	}
}
