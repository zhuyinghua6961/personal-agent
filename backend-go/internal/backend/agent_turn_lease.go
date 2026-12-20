package backend

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

func agentLeaseWindow() time.Duration {
	return 3 * timeouts.Current().Control
}

// A resumable turn has an absolute business deadline and a shorter execution
// lease. The caller must enter resumable execution before sending its first
// agent action, and use the returned turn for subsequent writes.
func beginAgentExecution(ctx context.Context, db transactionalDatabase, t *turn) (*turn, error) {
	if t.agentDeadline != nil {
		return t, nil
	}
	deadline, ok := ctx.Deadline()
	if t.dispatchKind != "interactive" || !ok {
		return nil, generationInterrupted
	}
	return transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (*turn, error) {
		execution := *t
		err := tx.QueryRow(ctx, `UPDATE conversation_turns SET agent_deadline_at=$2,agent_lease_generation=1,
			lease_expires_at=LEAST(clock_timestamp()+($3::double precision*interval '1 millisecond'),$4)
			WHERE id=$1 AND status='generating' AND agent_deadline_at IS NULL
				AND clock_timestamp()<LEAST(lease_expires_at,$2)
			RETURNING agent_deadline_at,agent_lease_generation`, t.TurnID, deadline, float64(agentLeaseWindow().Milliseconds()),
			deadline.Add(2*timeouts.Current().Control)).Scan(&execution.agentDeadline, &execution.agentLeaseGeneration)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, generationInterrupted
		}
		if err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, `UPDATE billing_requests SET delivery_deadline=$2,next_check=$2
			WHERE turn_id=$1 AND state='pending'`, t.TurnID, execution.agentDeadline.Add(2*timeouts.Current().Control)); err != nil {
			return nil, err
		}
		payload := execution.event()
		payload["accepting"] = true
		return &execution, appendEvent(ctx, tx, execution.accountID, "turn.agent.inputs", payload)
	})
}

func lockAgentExecution(ctx context.Context, tx pgx.Tx, t *turn) error {
	if t.agentDeadline == nil {
		return generationInterrupted
	}
	var valid bool
	err := tx.QueryRow(ctx, `WITH locked AS MATERIALIZED (
		SELECT agent_deadline_at,lease_expires_at,skill_evidence_invalid FROM conversation_turns
		WHERE id=$1 AND conversation_id=$2 AND status='generating' AND agent_lease_generation=$3 FOR UPDATE
	) SELECT NOT skill_evidence_invalid AND clock_timestamp()<LEAST(agent_deadline_at,lease_expires_at) FROM locked`,
		t.TurnID, t.conversationID, t.agentLeaseGeneration).Scan(&valid)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !valid {
		return generationInterrupted
	}
	return err
}

func renewAgentLease(ctx context.Context, db database, t *turn) error {
	_, err := db.Exec(ctx, `UPDATE conversation_turns
		SET lease_expires_at=LEAST(clock_timestamp()+($3::double precision*interval '1 millisecond'),
			agent_deadline_at+($4::double precision*interval '1 millisecond'))
		WHERE id=$1 AND agent_lease_generation=$2 AND status='generating'
			AND lease_expires_at>clock_timestamp()
			AND lease_expires_at<=clock_timestamp()+($4::double precision*interval '1 millisecond')`, t.TurnID, t.agentLeaseGeneration,
		float64(agentLeaseWindow().Milliseconds()), float64((2 * timeouts.Current().Control).Milliseconds()))
	return err
}

// Both the PostgreSQL poller and RabbitMQ recovery use this path while
// holding the expired parent turn. A successor must claim a new generation.
func recoverExpiredTurn(ctx context.Context, tx pgx.Tx, t *turn) (bool, error) {
	if t.agentDeadline == nil {
		return false, finishLocked(ctx, tx, t, generationInterrupted)
	}
	var withinDeadline, evidenceInvalid bool
	if err := tx.QueryRow(ctx, `SELECT clock_timestamp()<agent_deadline_at,skill_evidence_invalid
		FROM conversation_turns WHERE id=$1`, t.TurnID).Scan(&withinDeadline, &evidenceInvalid); err != nil {
		return false, err
	}
	if evidenceInvalid {
		return false, finishLocked(ctx, tx, t, skillEvidenceChanged)
	}
	if !withinDeadline {
		return false, finishLocked(ctx, tx, t, turnTimeout)
	}
	if err := closeAgentWork(ctx, tx, t, true, "AGENT_EXECUTION_LOST"); err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, `UPDATE conversation_turns SET status='queued',lease_expires_at=NULL
		WHERE id=$1`, t.TurnID); err != nil {
		return false, err
	}
	return true, nil
}

// Shutdown has already cancelled and joined the turn executor. Use the same
// recovery rules as lease expiry while ensuring only the current owner yields.
func yieldAgentExecution(ctx context.Context, db transactionalDatabase, t *turn, rabbit bool) error {
	_, err := transaction(ctx, db, pgx.TxOptions{}, func(tx pgx.Tx) (struct{}, error) {
		var result struct{}
		ok, err := lockGenerating(ctx, tx, t)
		if err != nil || !ok {
			return result, err
		}
		requeued, err := recoverExpiredTurn(ctx, tx, t)
		if err != nil || !requeued || !rabbit {
			return result, err
		}
		return result, redispatchInteractiveTurn(ctx, tx, t.TurnID)
	})
	return err
}

func closeAgentWork(ctx context.Context, tx pgx.Tx, t *turn, resuming bool, code string) error {
	type pendingTask struct {
		task       agentTask
		attempt    *string
		version    *int
		dispatched bool
	}
	tasks, err := queryRows(ctx, tx, "SELECT "+agentTaskColumns+",x.id,x.version,x.dispatched_at IS NOT NULL"+agentTaskFrom+
		` LEFT JOIN agent_task_attempts x ON x.task_id=a.id AND x.finished_at IS NULL
		WHERE a.turn_id=$1 AND a.status IN (`+activeAgentTasks+`) ORDER BY a.queued_at,a.id`, func(row rowScanner) (pendingTask, error) {
		var item pendingTask
		task := &item.task
		err := row.Scan(&task.ID, &task.SessionID, &task.Name, &task.Version, &task.Status,
			&item.attempt, &item.version, &item.dispatched)
		return item, err
	}, t.TurnID)
	if err != nil {
		return err
	}
	for _, item := range tasks {
		task := item.task
		if item.attempt != nil {
			attemptTask := task
			attemptTask.Version = *item.version
			outcome := "interrupted"
			if task.Version != *item.version {
				outcome = "superseded"
			}
			if err := closeAgentAttempt(ctx, tx, *item.attempt, outcome, nil, code); err != nil {
				return err
			}
			if err := recordAgentEvent(ctx, tx, t, attemptTask, "attempt."+outcome,
				object{"attemptId": *item.attempt, "errorCode": code}); err != nil {
				return err
			}
		}
		next := "interrupted"
		if resuming && (task.Status == "queued" || task.Status == "running" && !item.dispatched) {
			next = "queued"
		}
		if task.Status == next {
			continue
		}
		task.Status = next
		if _, err := tx.Exec(ctx, "UPDATE agent_tasks SET status=$2 WHERE id=$1", task.ID, task.Status); err != nil {
			return err
		}
		if err := recordAgentEvent(ctx, tx, t, task, next, object{"errorCode": code}); err != nil {
			return err
		}
	}
	return nil
}
