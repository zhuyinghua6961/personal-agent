package backend

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"personal-agent/backend-go/internal/messaging"
)

func TestCalendarScheduleAcrossDST(t *testing.T) {
	spec := scheduleSpec{Type: "cron", Timezone: "America/New_York", Expression: "30 1 * * *"}
	first, err := spec.next(time.Date(2026, 11, 1, 4, 0, 0, 0, time.UTC))
	if err != nil || first.Format(time.RFC3339) != "2026-11-01T05:30:00Z" {
		t.Fatalf("first %v: %v", first, err)
	}
	second, err := spec.next(first)
	if err != nil || second.Format(time.RFC3339) != "2026-11-02T06:30:00Z" {
		t.Fatalf("second %v: %v", second, err)
	}
	spec.Expression = "30 2 * * *"
	spring, err := spec.next(time.Date(2026, 3, 8, 5, 0, 0, 0, time.UTC))
	if err != nil || spring.Format(time.RFC3339) != "2026-03-09T06:30:00Z" {
		t.Fatalf("spring %v: %v", spring, err)
	}
}

func TestScheduledTaskRoundTrip(t *testing.T) {
	db := integrationDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	destination := uuid.NewString()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts(id) VALUES ('schedule-user'),('schedule-outsider')")
	exec("INSERT INTO conversations(id,account_id,title) VALUES ($1,'schedule-user','Report inbox')", destination)
	rt := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(object{"models": []object{{"id": "test/model", "name": "test", "providerId": "test", "providerName": "test"}}})
	}))
	defer rt.Close()
	s := &Service{db: db, runtime: &runtimeClient{base: rt.URL, client: *rt.Client(), timeout: time.Minute}}
	at := time.Now().Add(time.Hour).UTC()
	body, _ := json.Marshal(taskInput{Name: "Report", Instruction: "Generate test result", ModelID: "test/model", Destination: destination,
		Schedule: scheduleSpec{Type: "once", Timezone: "Asia/Shanghai", RunAt: &at}})
	req := httptest.NewRequest("POST", "/v1/scheduled-tasks", strings.NewReader(string(body))).WithContext(ctx)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Idempotency-Key", "test-create")
	out := httptest.NewRecorder()
	if err := s.saveTask(&request{Request: req, ResponseWriter: out, account: account{ID: "schedule-user"}}); err != nil {
		t.Fatal(err)
	}
	var task scheduledTask
	if err := json.Unmarshal(out.Body.Bytes(), &task); err != nil || out.Code != 201 {
		t.Fatalf("create: status %d, %s, %v", out.Code, out.Body.String(), err)
	}
	exec("UPDATE scheduled_tasks SET next_at=clock_timestamp()-interval '2 seconds', spec=jsonb_set(spec,'{runAt}',to_jsonb(clock_timestamp()-interval '2 seconds')) WHERE id=$1", task.ID)
	if err := scanDueTask(ctx, db); err != nil {
		t.Fatal(err)
	}
	var runID string
	if err := db.QueryRow(ctx, "SELECT id FROM scheduled_task_runs WHERE task_id=$1", task.ID).Scan(&runID); err != nil {
		t.Fatal(err)
	}

	// With an AMQP test vhost, every stage crosses the real publisher, broker, and consumer.
	runStage := func(topic string, handle func(context.Context, string) error, target string) {
		t.Helper()
		url := os.Getenv("TEST_RABBITMQ_URL")
		if url == "" {
			if err := handle(ctx, target); err != nil {
				t.Fatal(err)
			}
			return
		}
		stageCtx, stop := context.WithCancel(ctx)
		defer stop()
		conn, err := messaging.Open(ctx, url)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		done := make(chan struct{})
		go func() { defer close(done); runPublisher(stageCtx, db, url) }()
		defer func() { stop(); <-done }()
		var seen bool
		err = messaging.Consume(stageCtx, conn, topic, func(ctx context.Context, work messaging.Work, ack func() error) error {
			if work.Target != target {
				return nil
			}
			if err := handle(ctx, work.Target); err != nil {
				return err
			}
			if err := ack(); err != nil {
				return err
			}
			seen = true
			stop()
			return nil
		})
		if !seen {
			t.Fatalf("consumer %s: %v", topic, err)
		}
	}
	runStage(scheduledRunTopic, s.dispatchTaskRun, runID)
	if err := s.dispatchTaskRun(ctx, runID); err != nil {
		t.Fatal(err)
	}
	var turnID string
	if err := db.QueryRow(ctx, "SELECT turn_id FROM scheduled_task_runs WHERE id=$1", runID).Scan(&turnID); err != nil {
		t.Fatal(err)
	}
	legacy, err := claimTurn(ctx, db, time.Minute)
	if err != nil || legacy.turn != nil {
		t.Fatalf("PostgreSQL fallback claimed a scheduled turn: %v", err)
	}
	runStage(scheduledConversationTopic, func(ctx context.Context, id string) error {
		turn, err := claimScheduledTurn(ctx, db, id, time.Minute)
		if err != nil {
			return err
		}
		if turn == nil {
			t.Fatal("scheduled turn was not claimed")
		}
		return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			if err := lockScheduledTurnTask(ctx, tx, id); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "UPDATE conversation_messages SET content='Test report' WHERE id=$1", turn.AssistantID); err != nil {
				return err
			}
			return finishLocked(ctx, tx, turn, nil)
		})
	}, turnID)
	runStage(scheduledDeliveryTopic, s.deliverTaskRun, runID)
	if err := s.deliverTaskRun(ctx, runID); err != nil {
		t.Fatal(err)
	}
	var runState, deliveryState, taskState string
	if err := db.QueryRow(ctx, `SELECT t.state,r.status,d.status FROM scheduled_tasks t JOIN scheduled_task_runs r ON r.task_id=t.id
		JOIN task_run_deliveries d ON d.run_id=r.id WHERE r.id=$1`, runID).Scan(&taskState, &runState, &deliveryState); err != nil {
		t.Fatal(err)
	}
	if taskState != "completed" || runState != "succeeded" || deliveryState != "delivered" {
		t.Fatalf("states %s %s %s", taskState, runState, deliveryState)
	}
	out = httptest.NewRecorder()
	req = withTestID(httptest.NewRequest("GET", "/", nil).WithContext(ctx), destination)
	if err := s.conversationDetail(&request{Request: req, ResponseWriter: out, account: account{ID: "schedule-user"}}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.Body.String(), "Test report") || strings.Count(out.Body.String(), "scheduledRunId") != 1 {
		t.Fatalf("detail %s", out.Body.String())
	}
	history, _, err := readHistoryTurns(ctx, db, destination, 0, 1<<62, 20, internalContextBodyLimit, true)
	if err != nil || len(history) != 1 || len(history[0].messages) != 1 || history[0].messages[0].Content != "Test report" {
		t.Fatalf("follow-up history: %#v %v", history, err)
	}
	if err := s.conversationDetail(&request{Request: req, ResponseWriter: httptest.NewRecorder(), account: account{ID: "schedule-outsider"}}); err != conversationMissing {
		t.Fatalf("expected owner check, got %v", err)
	}
}

func TestInteractiveWorkRecovery(t *testing.T) {
	db := integrationDB(t)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO accounts(id) VALUES ($1)", evalAccount)
	fixture := harnessEvalCase{ID: "work-recovery"}
	fixture.Input.Query = "Test in-flight recovery"
	ids := seedEvalTurn(t, db, fixture, strings.Repeat("a", 64))
	if err := recoverInteractiveWork(ctx, db); err != nil {
		t.Fatal(err)
	}
	var outboxID string
	if err := db.QueryRow(ctx, "SELECT id FROM message_outbox WHERE aggregate_id=$1 AND topic=$2", ids.TurnID, interactiveTopic).Scan(&outboxID); err != nil {
		t.Fatal(err)
	}
	exec("UPDATE message_outbox SET published_at=clock_timestamp()-interval '70 seconds',generation=5 WHERE id=$1", outboxID)
	if err := recoverInteractiveWork(ctx, db); err != nil {
		t.Fatal(err)
	}
	var generation int
	var pending bool
	if err := db.QueryRow(ctx, "SELECT generation,published_at IS NULL FROM message_outbox WHERE id=$1", outboxID).Scan(&generation, &pending); err != nil || !pending || generation != 6 {
		t.Fatalf("recovery did not re-arm original message: %d, %v, %v", generation, pending, err)
	}
	claim, err := claimTurn(ctx, db, time.Minute)
	if err != nil || claim.turn == nil {
		t.Fatalf("claim: %v", err)
	}
	exec("UPDATE conversation_turns SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", ids.TurnID)
	if err := recoverInteractiveWork(ctx, db); err != nil {
		t.Fatal(err)
	}
	var state, code string
	if err := db.QueryRow(ctx, "SELECT status,failure_code FROM conversation_turns WHERE id=$1", ids.TurnID).Scan(&state, &code); err != nil || state != "failed" || code != generationInterrupted.Code {
		t.Fatalf("lease recovery %s %s: %v", state, code, err)
	}
}
