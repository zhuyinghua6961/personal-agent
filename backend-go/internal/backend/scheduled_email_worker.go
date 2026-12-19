package backend

import (
	"context"
	"errors"
	"log"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/timeouts"
)

const taskEmailMaxAttempts = 3

type taskEmailClaim struct {
	runID, taskID, token, kind, code string
	finished                         time.Time
	attempts                         int
}

func (s *Service) recoverTaskEmails(ctx context.Context) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		enabled, err := scheduledEmailEnabled(ctx, tx, true)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `WITH expired AS (
		SELECT run_id FROM scheduled_task_emails
		WHERE (status IN ('preparing','sending') AND lease_until<=statement_timestamp())
		   OR (status='pending' AND expires_at<=statement_timestamp())
		ORDER BY COALESCE(lease_until,expires_at),run_id LIMIT 50 FOR UPDATE SKIP LOCKED
	), recovery AS (
		SELECT e.run_id,
		    CASE WHEN status='sending' THEN 'unknown'
		         WHEN status='preparing' AND NOT $2 AND statement_timestamp()<expires_at THEN 'pending'
		         WHEN attempts=0 THEN 'skipped'
		         WHEN status='preparing' AND attempts<$1 AND statement_timestamp()+backoff<expires_at THEN 'pending'
		         ELSE 'failed' END AS status,
		    CASE WHEN NOT $2 THEN statement_timestamp() ELSE statement_timestamp()+backoff END AS next_attempt_at,
		    (NOT $2 AND status='preparing' AND statement_timestamp()<expires_at) AS refund
		FROM expired x JOIN scheduled_task_emails e USING(run_id)
		CROSS JOIN LATERAL (SELECT CASE WHEN attempts=1 THEN interval '1 minute' ELSE interval '5 minutes' END AS backoff) delay
	)
	UPDATE scheduled_task_emails e SET status=r.status, claim_token=NULL, lease_until=NULL,
	   attempts=attempts-r.refund::int,
	   error_code=CASE r.status WHEN 'unknown' THEN 'SMTP_RESULT_UNKNOWN' WHEN 'pending' THEN 'PREPARATION_INTERRUPTED'
	      ELSE COALESCE(e.error_code,'NOTIFICATION_EXPIRED') END,
	   finished_at=CASE WHEN r.status<>'pending' THEN statement_timestamp() END,
	   next_attempt_at=CASE WHEN r.status='pending' THEN r.next_attempt_at ELSE e.next_attempt_at END
	FROM recovery r WHERE r.run_id=e.run_id`, taskEmailMaxAttempts, enabled)
		return err
	})
}

func (s *Service) claimTaskEmail(ctx context.Context) (*taskEmailClaim, error) {
	budgets := timeouts.Current()
	lease := 2 * (budgets.Standard + budgets.Control)
	return transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (*taskEmailClaim, error) {
		enabled, err := scheduledEmailEnabled(ctx, tx, true)
		if err != nil || !enabled {
			return nil, err
		}
		claim := &taskEmailClaim{token: uuid.NewString()}
		err = tx.QueryRow(ctx, `WITH candidate AS (
		SELECT run_id FROM scheduled_task_emails WHERE status='pending' AND next_attempt_at<=statement_timestamp()
		  AND expires_at>statement_timestamp() AND attempts<$3
		ORDER BY next_attempt_at,run_id LIMIT 1 FOR UPDATE SKIP LOCKED
	)
	UPDATE scheduled_task_emails e SET status='preparing', attempts=attempts+1, claim_token=$1,
	    lease_until=statement_timestamp()+make_interval(secs=>$2), error_code=NULL
	FROM candidate c JOIN scheduled_task_runs r ON r.id=c.run_id
	WHERE e.run_id=c.run_id
	RETURNING e.run_id,r.task_id,e.kind,COALESCE(r.error_code,''),r.finished_at,e.attempts`,
			claim.token, lease.Seconds(), taskEmailMaxAttempts).
			Scan(&claim.runID, &claim.taskID, &claim.kind, &claim.code, &claim.finished, &claim.attempts)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return claim, err
	})
}

type taskEmailAuthorization struct {
	address  string
	deadline time.Time
}

func taskEmailClaimTask(ctx context.Context, tx pgx.Tx, claim *taskEmailClaim) (scheduledTask, taskSnapshot, error) {
	task, err := lockTaskForRun(ctx, tx, claim.runID)
	if err != nil {
		return task, taskSnapshot{}, err
	}
	var snapshot taskSnapshot
	err = tx.QueryRow(ctx, "SELECT snapshot FROM scheduled_task_runs WHERE id=$1", claim.runID).Scan(&snapshot)
	return task, snapshot, err
}

func (s *Service) authorizeTaskEmail(ctx context.Context, claim *taskEmailClaim) (taskEmailAuthorization, error) {
	return transaction(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) (taskEmailAuthorization, error) {
		var result taskEmailAuthorization
		enabled, err := scheduledEmailEnabled(ctx, tx, true)
		if err != nil {
			return result, err
		}
		if !enabled {
			return result, deferTaskEmail(ctx, tx, claim)
		}
		task, snapshot, err := taskEmailClaimTask(ctx, tx, claim)
		if err != nil {
			return result, err
		}
		address, err := verifiedTaskEmail(ctx, tx, task.AccountID, true)
		if err != nil {
			return result, err
		}
		var remaining float64
		start := time.Now()
		err = tx.QueryRow(ctx, `SELECT EXTRACT(EPOCH FROM LEAST(lease_until,expires_at)-clock_timestamp())
			FROM scheduled_task_emails WHERE run_id=$1 AND claim_token=$2 AND status='preparing'
			  AND lease_until>clock_timestamp() FOR UPDATE`, claim.runID, claim.token).Scan(&remaining)
		if errors.Is(err, pgx.ErrNoRows) {
			return result, nil
		}
		if err != nil {
			return result, err
		}
		code := ""
		switch {
		case !task.allowsEmail(snapshot, claim.kind):
			code = "NOTIFICATION_REVOKED"
		case address == "":
			code = noVerifiedEmail.Code
		}
		if code != "" {
			return result, writeTaskEmailOutcome(ctx, tx, claim, "preparing", smtpOutcome{status: "skipped", code: code})
		}
		control := timeouts.Current().Control
		deadline := start.Add(time.Duration(remaining*float64(time.Second)) - control)
		if !deadline.After(time.Now()) {
			return result, writeTaskEmailOutcome(ctx, tx, claim, "preparing", smtpOutcome{status: "pending", code: "NOTIFICATION_EXPIRED"})
		}
		err = useLimit(ctx, tx, "scheduled-task-smtp", s.self.digest(task.AccountID), 3600, 30)
		if errors.Is(err, codeLimited) {
			return result, writeTaskEmailOutcome(ctx, tx, claim, "preparing", smtpOutcome{status: "skipped", code: "SMTP_RATE_LIMITED"})
		}
		if err != nil {
			return result, err
		}
		tag, err := tx.Exec(ctx, `UPDATE scheduled_task_emails SET status='sending',smtp_attempts=smtp_attempts+1
			WHERE run_id=$1 AND claim_token=$2 AND status='preparing' AND lease_until>clock_timestamp() AND expires_at>clock_timestamp()`,
			claim.runID, claim.token)
		if err != nil || tag.RowsAffected() == 0 {
			return result, err
		}
		return taskEmailAuthorization{address: address, deadline: deadline}, nil
	})
}

func writeTaskEmailOutcome(ctx context.Context, db database, claim *taskEmailClaim, from string, outcome smtpOutcome) error {
	_, err := db.Exec(ctx, `WITH decision AS (
		SELECT run_id,
		  CASE WHEN $4='pending' AND (attempts >= $6 OR statement_timestamp()+backoff >= expires_at) THEN 'failed'
		       ELSE $4 END AS status,
		  statement_timestamp()+backoff AS retry_at
		FROM scheduled_task_emails
		CROSS JOIN LATERAL (SELECT CASE WHEN attempts=1 THEN interval '1 minute' ELSE interval '5 minutes' END AS backoff) delay
		WHERE run_id=$1
	)
	UPDATE scheduled_task_emails e SET status=d.status, error_code=NULLIF($5,''),
	  claim_token=NULL,lease_until=NULL,finished_at=CASE WHEN d.status<>'pending' THEN clock_timestamp() END,
	  next_attempt_at=CASE WHEN d.status='pending' THEN d.retry_at ELSE e.next_attempt_at END
	FROM decision d WHERE e.run_id=d.run_id AND e.claim_token=$2 AND e.status=$3 AND e.lease_until>clock_timestamp()`,
		claim.runID, claim.token, from, outcome.status, outcome.code, taskEmailMaxAttempts)
	return err
}

func deferTaskEmail(ctx context.Context, tx pgx.Tx, claim *taskEmailClaim) error {
	_, err := tx.Exec(ctx, `UPDATE scheduled_task_emails SET
		status=CASE WHEN expires_at>statement_timestamp() THEN 'pending' ELSE 'skipped' END,
		attempts=attempts-1, claim_token=NULL, lease_until=NULL, next_attempt_at=statement_timestamp(),
		finished_at=CASE WHEN expires_at<=statement_timestamp() THEN statement_timestamp() END,
		error_code=CASE WHEN expires_at<=statement_timestamp() THEN 'NOTIFICATION_EXPIRED' END
		WHERE run_id=$1 AND claim_token=$2 AND status='preparing'`, claim.runID, claim.token)
	return err
}

func (s *Service) finishTaskEmail(ctx context.Context, claim *taskEmailClaim, from string, outcome smtpOutcome) error {
	if outcome.status != "pending" {
		return writeTaskEmailOutcome(ctx, s.db, claim, from, outcome)
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if from == "preparing" {
			enabled, err := scheduledEmailEnabled(ctx, tx, true)
			if err != nil {
				return err
			}
			if !enabled {
				return deferTaskEmail(ctx, tx, claim)
			}
		}
		task, snapshot, err := taskEmailClaimTask(ctx, tx, claim)
		if err != nil {
			return err
		}
		if !task.allowsEmail(snapshot, claim.kind) {
			outcome.status, outcome.code = "skipped", "NOTIFICATION_REVOKED"
		}
		return writeTaskEmailOutcome(ctx, tx, claim, from, outcome)
	})
}

func (s *Service) processTaskEmail(ctx context.Context, claim *taskEmailClaim) error {
	start := time.Now()
	budgets := timeouts.Current()
	prepare, cancel := context.WithTimeout(ctx, budgets.Standard)
	settings, password, err := s.self.mailSender(prepare)
	cancel()
	from := "preparing"
	outcome := smtpOutcome{"pending", "MAIL_UNAVAILABLE", "prepare"}
	if err == nil {
		title, body := taskEmailContent(s.auth.origin, claim.taskID, claim.runID, claim.kind, claim.code, claim.finished)
		control, cancel := context.WithTimeout(ctx, budgets.Control)
		authorization, err := s.authorizeTaskEmail(control, claim)
		cancel()
		if err != nil || authorization.address == "" {
			return err
		}
		from = "sending"
		send, cancel := context.WithDeadline(ctx, authorization.deadline)
		outcome = settings.submit(send, password, authorization.address, title, body)
		cancel()
	}
	write, cancel := context.WithTimeout(context.WithoutCancel(ctx), budgets.Control)
	defer cancel()
	err = s.finishTaskEmail(write, claim, from, outcome)
	log.Printf("Scheduled email run=%s attempt=%s count=%d type=%s stage=%s outcome=%s code=%s elapsed=%s write_error=%t",
		claim.runID, claim.token, claim.attempts, claim.kind, outcome.stage, outcome.status, outcome.code, time.Since(start).Round(time.Millisecond), err != nil)
	return err
}

func (s *Service) maintainTaskEmails(ctx context.Context) {
	for ctx.Err() == nil {
		control, cancel := context.WithTimeout(ctx, timeouts.Current().Control)
		err := s.recoverTaskEmails(control)
		var claim *taskEmailClaim
		if err == nil {
			claim, err = s.claimTaskEmail(control)
		}
		cancel()
		if err == nil && claim != nil {
			err = s.processTaskEmail(ctx, claim)
		}
		if err != nil && ctx.Err() == nil {
			log.Printf("Scheduled email worker failed (%T)", err)
		}
		if err != nil || claim == nil {
			pause(ctx, time.Second)
		}
	}
}
