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

	"github.com/go-chi/chi/v5"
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
	for _, tc := range []struct {
		frequency string
		slots     []calendarTime
		start     string
		want      []string
	}{
		{"daily", []calendarTime{{Time: "08:00"}, {Time: "17:00"}}, "2026-12-06T09:00:00+08:00",
			[]string{"2026-12-06T09:00:00Z", "2026-12-07T00:00:00Z"}},
		{"weekly", []calendarTime{{Day: 1, Time: "09:00"}, {Day: 5, Time: "09:00"}, {Day: 5, Time: "17:00"}}, "2026-12-06T08:00:00+08:00",
			[]string{"2026-12-07T01:00:00Z", "2026-12-11T01:00:00Z", "2026-12-11T09:00:00Z"}},
		{"monthly", []calendarTime{{Day: 5, Time: "09:00"}, {Day: 31, Time: "17:00"}}, "2026-02-07T00:00:00+08:00",
			[]string{"2026-03-05T01:00:00Z", "2026-03-31T09:00:00Z"}},
	} {
		t.Run(tc.frequency, func(t *testing.T) {
			spec := scheduleSpec{Type: "calendar", Timezone: "Asia/Shanghai", Frequency: tc.frequency, Times: tc.slots}
			at, _ := time.Parse(time.RFC3339, tc.start)
			for _, want := range tc.want {
				var err error
				at, err = spec.next(at)
				if err != nil || at.Format(time.RFC3339) != want {
					t.Fatalf("got %v, %v; want %s", at, err, want)
				}
			}
		})
	}
	spec = scheduleSpec{Type: "calendar", Timezone: "America/New_York", Frequency: "weekly", Times: []calendarTime{{Day: 7, Time: "01:30"}}}
	first, err = spec.next(time.Date(2026, 11, 1, 4, 0, 0, 0, time.UTC))
	if err != nil || first.Format(time.RFC3339) != "2026-11-01T05:30:00Z" {
		t.Fatalf("calendar fall-back first %v: %v", first, err)
	}
	second, err = spec.next(first)
	if err != nil || second.Format(time.RFC3339) != "2026-11-08T06:30:00Z" {
		t.Fatalf("calendar fall-back second %v: %v", second, err)
	}
}

func TestScheduledTaskRoundTrip(t *testing.T) {
	t.Setenv("SCHEDULED_TASKS_ENABLED", "true")
	t.Setenv("CONVERSATION_DISPATCH_MODE", "rabbitmq")
	t.Setenv("RABBITMQ_URL", "amqp://unused")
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
	body, _ := json.Marshal(taskInput{Name: "Report", Instruction: "Generate test result", ModelID: "test/model",
		Schedule: scheduleSpec{Type: "once", Timezone: "Asia/Shanghai", RunAt: &at}})
	route := chi.NewRouteContext()
	route.URLParams.Add("conversationID", destination)
	req := httptest.NewRequest("POST", "/v1/conversations/"+destination+"/scheduled-tasks", strings.NewReader(string(body))).
		WithContext(context.WithValue(ctx, chi.RouteCtxKey, route))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Idempotency-Key", "test-create")
	out := httptest.NewRecorder()
	if err := s.saveTask(&request{Request: req, ResponseWriter: out, account: account{ID: "schedule-user"}}); err != nil {
		t.Fatal(err)
	}
	var task scheduledTask
	if err := json.Unmarshal(out.Body.Bytes(), &task); err != nil || out.Code != 201 || task.ConversationID == nil || *task.ConversationID != destination {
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

	submission := turnSubmission{key: "prior-turn", model: "test/model", content: "Existing conversation context", thinkingMode: "default", timeZone: "Asia/Shanghai"}
	requestID := uuid.NewString()
	config, err := s.prepareTurn(ctx, requestID, submission)
	if err != nil {
		t.Fatal(err)
	}
	var interactive turnIDs
	if err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		var err error
		interactive, err = queueTurn(ctx, tx, "schedule-user", destination, requestID, submission, config)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.dispatchTaskRun(ctx, runID); err != nil {
		t.Fatal(err)
	}
	var waiting bool
	if err := db.QueryRow(ctx, `SELECT r.status='queued' AND o.available_at>clock_timestamp()
		FROM scheduled_task_runs r JOIN message_outbox o ON o.aggregate_id=r.id AND o.topic='schedule.run' WHERE r.id=$1`, runID).Scan(&waiting); err != nil || !waiting {
		t.Fatalf("run did not wait for the interactive turn: %t %v", waiting, err)
	}
	exec("UPDATE conversation_turns SET status='completed' WHERE id=$1", interactive.TurnID)
	exec("UPDATE conversation_messages SET content='Earlier answer' WHERE id=$1", interactive.AssistantID)
	exec("UPDATE message_outbox SET available_at=clock_timestamp() WHERE aggregate_id=$1 AND topic='schedule.run'", runID)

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
	exec(`INSERT INTO billing_requests(channel,source_id,turn_id,account_id,model_version,model_id,provider_id,upstream_model,
		currency,phase,prices,usage_format,state,started_at,reserve)
		VALUES('scheduled',$1,$2,'schedule-user',gen_random_uuid(),'test/model','test','model','CNY',
		'shadow','{1000000,0,0,1000000}','uncached','waiting',clock_timestamp(),1000)`, runID, turnID)
	legacy, err := claimTurn(ctx, db, time.Minute)
	if err != nil || legacy.turn != nil {
		t.Fatalf("PostgreSQL fallback claimed a scheduled turn: %v", err)
	}
	runStage(scheduledConversationTopic, func(ctx context.Context, id string) error {
		turn, err := claimScheduledTurn(ctx, db, id, time.Minute)
		if err != nil {
			return err
		}
		if turn == nil || turn.conversationID != destination {
			t.Fatalf("scheduled turn not claimed in bound conversation: %+v", turn)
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
	var runState, taskState string
	var delivered bool
	if err := db.QueryRow(ctx, `SELECT t.state,r.status,EXISTS(SELECT 1 FROM task_run_deliveries WHERE run_id=r.id)
		FROM scheduled_tasks t JOIN scheduled_task_runs r ON r.task_id=t.id WHERE r.id=$1`, runID).Scan(&taskState, &runState, &delivered); err != nil {
		t.Fatal(err)
	}
	if taskState != "completed" || runState != "succeeded" || delivered {
		t.Fatalf("states %s %s, forwarded %t", taskState, runState, delivered)
	}
	var billingOutcome string
	if err := db.QueryRow(ctx, `SELECT f.outcome FROM billing_delivery_facts f JOIN billing_requests b ON b.id=f.request_id
		WHERE b.source_id=$1 AND f.recorded_at<b.delivery_deadline`, runID).Scan(&billingOutcome); err != nil || billingOutcome != "delivered" {
		t.Fatalf("scheduled result did not record billing delivery: %q %v", billingOutcome, err)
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
	if err != nil || len(history) != 2 || len(history[0].messages) != 2 || history[0].messages[1].Content != "Test report" ||
		len(history[1].messages) != 2 || history[1].messages[0].Content != "Existing conversation context" {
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
