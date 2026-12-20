package backend

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func TestScheduledEmailSMTPOutcomes(t *testing.T) {
	for _, test := range []struct{ name, reply, want string }{
		{"accepted", "250 queued", "sent"},
		{"accepted 2xx", "251 queued", "sent"},
		{"try again", "451 slow down", "pending"},
		{"permanently rejected", "550 rejected", "failed"},
		{"receipt lost", "", "unknown"},
	} {
		t.Run(test.name, func(t *testing.T) {
			server, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			defer server.Close()
			done := make(chan error, 1)
			go func() {
				conn, err := server.Accept()
				if err != nil {
					done <- err
					return
				}
				defer conn.Close()
				done <- smtpTestExchange(conn, test.reply)
			}()
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			settings := smtpSettings{Host: "127.0.0.1", Port: server.Addr().(*net.TCPAddr).Port, From: "from@example.test"}
			outcome := settings.submit(ctx, "", "to@example.test", "Test", "Test")
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if outcome.status != test.want || outcome.stage != "receipt" {
				t.Fatalf("got %+v, want %s at receipt", outcome, test.want)
			}
		})
	}
}

func smtpTestExchange(conn net.Conn, receipt string) error {
	if err := conn.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
		return err
	}
	reply := func(line string) error {
		_, err := io.WriteString(conn, line+"\r\n")
		return err
	}
	if err := reply("220 test"); err != nil {
		return err
	}
	reader := bufio.NewReader(conn)
	for _, command := range []string{"EHLO ", "MAIL FROM:", "RCPT TO:", "DATA"} {
		line, err := reader.ReadString('\n')
		if err != nil {
			return err
		}
		if !strings.HasPrefix(line, command) {
			return fmt.Errorf("expected %s, got %q", command, line)
		}
		answer := "250 OK"
		if command == "DATA" {
			answer = "354 send body"
		}
		if err := reply(answer); err != nil {
			return err
		}
	}
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return err
		}
		if line == ".\r\n" {
			break
		}
	}
	if receipt == "" {
		return nil
	}
	return reply(receipt)
}

func TestScheduledEmailClaimAndRecovery(t *testing.T) {
	db := integrationDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	t.Setenv("SCHEDULED_TASKS_ENABLED", "true")
	t.Setenv("SCHEDULED_TASK_EMAIL_ENABLED", "true")
	s := &Service{db: db, self: &selfService{codeKey: make([]byte, 32)}}
	taskID := uuid.NewString()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts(id,email,email_verified) VALUES ('mail-user','first@example.test',true)")
	exec(`INSERT INTO scheduled_tasks(id,account_id,name,instruction,spec,model_id,creation_key,email_on_success)
		VALUES($1,'mail-user','Test','Test','{}','mock/chat','mail',true)`, taskID)
	makeRun := func(old bool) string {
		t.Helper()
		var id string
		err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			task, err := scanTask(tx.QueryRow(ctx, "SELECT "+taskColumns+" FROM scheduled_tasks WHERE id=$1 FOR UPDATE", taskID))
			if err != nil {
				return err
			}
			id, err = insertTaskRun(ctx, tx, task, "manual", nil, uuid.NewString(), "queued", nil)
			if err != nil {
				return err
			}
			if old {
				if _, err := tx.Exec(ctx, "UPDATE scheduled_task_runs SET snapshot=snapshot-'emailNotifications' WHERE id=$1", id); err != nil {
					return err
				}
			}
			run, err := lockTaskRun(ctx, tx, id)
			if err != nil {
				return err
			}
			for range 2 {
				if err := settleTaskRun(ctx, tx, task, run, "succeeded", ""); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	type claimResult struct {
		claim *taskEmailClaim
		err   error
	}
	claimOnce := func() *taskEmailClaim {
		t.Helper()
		claims := make(chan claimResult, 8)
		start := make(chan struct{})
		for range cap(claims) {
			go func() {
				<-start
				claim, err := s.claimTaskEmail(ctx)
				claims <- claimResult{claim, err}
			}()
		}
		close(start)
		var winner *taskEmailClaim
		for range cap(claims) {
			result := <-claims
			if result.err != nil {
				t.Fatal(result.err)
			}
			if result.claim != nil {
				if winner != nil {
					t.Fatal("multiple workers claimed one email")
				}
				winner = result.claim
			}
		}
		if winner == nil {
			t.Fatal("no claim")
		}
		return winner
	}
	status := func(id, expectedState, expectedCode string, expectedAttempts int) {
		t.Helper()
		var state, code string
		var attempts int
		if err := db.QueryRow(ctx, "SELECT status,COALESCE(error_code,''),attempts FROM scheduled_task_emails WHERE run_id=$1", id).
			Scan(&state, &code, &attempts); err != nil {
			t.Fatal(err)
		}
		if state != expectedState || code != expectedCode || attempts != expectedAttempts {
			t.Fatalf("state %s code %s attempts %d, want %s %s %d", state, code, attempts, expectedState, expectedCode, expectedAttempts)
		}
	}
	authorize := func(claim *taskEmailClaim, expected string) {
		t.Helper()
		authorization, err := s.authorizeTaskEmail(ctx, claim)
		if err != nil || authorization.address != expected {
			t.Fatalf("authorization %+v: %v", authorization, err)
		}
	}
	recoverExpired := func(id string) {
		t.Helper()
		exec("UPDATE scheduled_task_emails SET lease_until=now()-interval '1 second' WHERE run_id=$1", id)
		if err := s.recoverTaskEmails(ctx); err != nil {
			t.Fatal(err)
		}
	}
	oldID := makeRun(true)
	var count int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM scheduled_task_emails WHERE run_id=$1", oldID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("historical snapshot created %d notifications: %v", count, err)
	}

	runID := makeRun(false)
	stale := claimOnce()
	status(runID, "preparing", "", 1)
	recoverExpired(runID)
	status(runID, "pending", "PREPARATION_INTERRUPTED", 1)
	exec("UPDATE scheduled_task_emails SET next_attempt_at=now() WHERE run_id=$1", runID)
	claim := claimOnce()
	authorize(stale, "")
	exec("UPDATE accounts SET email='latest@example.test' WHERE id='mail-user'")
	authorize(claim, "latest@example.test")
	if err := s.finishTaskEmail(ctx, claim, "sending", smtpOutcome{status: "pending", code: "SMTP_TEMPORARY_FAILURE"}); err != nil {
		t.Fatal(err)
	}
	status(runID, "pending", "SMTP_TEMPORARY_FAILURE", 2)
	var enoughBackoff bool
	err := db.QueryRow(ctx, "SELECT next_attempt_at >= now()+interval '4 minutes 59 seconds' FROM scheduled_task_emails WHERE run_id=$1", runID).Scan(&enoughBackoff)
	if err != nil || !enoughBackoff {
		t.Fatalf("five-minute backoff was not applied: %v", err)
	}
	exec("UPDATE scheduled_task_emails SET next_attempt_at=now() WHERE run_id=$1", runID)
	claim = claimOnce()
	authorize(claim, "latest@example.test")
	if err := s.finishTaskEmail(ctx, claim, "sending", smtpOutcome{status: "pending", code: "SMTP_TEMPORARY_FAILURE"}); err != nil {
		t.Fatal(err)
	}
	status(runID, "failed", "SMTP_TEMPORARY_FAILURE", 3)

	runID = makeRun(false)
	claim = claimOnce()
	authorize(claim, "latest@example.test")
	recoverExpired(runID)
	if err := s.finishTaskEmail(ctx, claim, "sending", smtpOutcome{status: "sent"}); err != nil {
		t.Fatal(err)
	}
	status(runID, "unknown", "SMTP_RESULT_UNKNOWN", 1)

	runID = makeRun(false)
	claim = claimOnce()
	authorize(claim, "latest@example.test")
	exec("UPDATE scheduled_tasks SET email_success_version=email_success_version+1 WHERE id=$1", taskID)
	if err := s.finishTaskEmail(ctx, claim, "sending", smtpOutcome{status: "pending", code: "SMTP_TEMPORARY_FAILURE"}); err != nil {
		t.Fatal(err)
	}
	status(runID, "skipped", "NOTIFICATION_REVOKED", 1)

	if changed, err := AdoptFeatureSettings(ctx, db, []string{"true", "true", "false", "false", "false", "false"}); !changed || err != nil {
		t.Fatalf("adopt: %v %v", changed, err)
	}
	runID = makeRun(false)
	exec("UPDATE scheduled_task_emails SET attempts=2 WHERE run_id=$1", runID)
	claim = claimOnce()
	status(runID, "preparing", "", 3)
	exec("UPDATE admin_feature_settings SET enabled=false,revision=revision+1 WHERE key='scheduled_task_email'")
	pausedID := makeRun(false)
	if err := db.QueryRow(ctx, "SELECT count(*) FROM scheduled_task_emails WHERE run_id=$1", pausedID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("paused completion created %d notifications: %v", count, err)
	}
	authorize(claim, "")
	status(runID, "pending", "", 2)
	if claim, err := s.claimTaskEmail(ctx); claim != nil || err != nil {
		t.Fatalf("paused claim: %+v %v", claim, err)
	}
	exec("UPDATE admin_feature_settings SET enabled=true,revision=revision+1 WHERE key='scheduled_task_email'")
	claim = claimOnce()
	status(runID, "preparing", "", 3)
	authorize(claim, "latest@example.test")
	exec("UPDATE admin_feature_settings SET enabled=false,revision=revision+1 WHERE key='scheduled_tasks'")
	if err := s.finishTaskEmail(ctx, claim, "sending", smtpOutcome{status: "sent"}); err != nil {
		t.Fatal(err)
	}
	status(runID, "sent", "", 3)
}
