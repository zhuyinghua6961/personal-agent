package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

const agentTestAccount = "agent-test"

func insertAgentTestConversation(t *testing.T, db *pgxpool.Pool) string {
	t.Helper()
	id := uuid.NewString()
	if _, err := db.Exec(t.Context(), "INSERT INTO accounts(id) VALUES ($1) ON CONFLICT DO NOTHING", agentTestAccount); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(t.Context(), "INSERT INTO conversations(id,account_id,title) VALUES ($1,$2,'Agent test')", id, agentTestAccount); err != nil {
		t.Fatal(err)
	}
	return id
}

func startAgentTestTurn(t *testing.T, db *pgxpool.Pool, conversation string) *turn {
	t.Helper()
	turnID, userID, assistantID := uuid.NewString(), uuid.NewString(), uuid.NewString()
	_, err := db.Exec(t.Context(), `INSERT INTO conversation_turns
		(id,conversation_id,idempotency_key,user_message_id,assistant_message_id,model_id,request_id,status)
		VALUES ($1,$2,$1::uuid::text,$3,$4,'mock/chat','agent-integration','queued')`, turnID, conversation, userID, assistantID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(t.Context(), `INSERT INTO conversation_messages(id,conversation_id,turn_id,role,content)
		VALUES ($1,$2,$3,'user','compare documents'),($4,$2,$3,'assistant','')`, userID, conversation, turnID, assistantID)
	if err != nil {
		t.Fatal(err)
	}
	claim, err := claimTurn(t.Context(), db, turnLease())
	if err != nil || claim.turn == nil || claim.turn.TurnID != turnID {
		t.Fatalf("claim queued turn: %+v %v", claim, err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	parent, err := beginAgentExecution(ctx, db, claim.turn)
	if err != nil {
		t.Fatal(err)
	}
	return parent
}

func newAgentTestCommand(kind string) agentCommand {
	return agentCommand{ID: uuid.NewString(), Kind: kind, Spec: &agentTaskSpec{Goal: "Read the agreement", ReportFormat: "Markdown"}}
}

func TestAgentTaskCapacityAndWake(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	store := agentTaskStore{db}
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	first := newAgentTestCommand("create")
	created, err := store.command(ctx, parent, first)
	if err != nil {
		t.Fatal(err)
	}
	replayed, err := store.command(ctx, parent, first)
	if err != nil || replayed != created {
		t.Fatalf("replayed create returned %+v, %v", replayed, err)
	}
	first.Spec.Goal = "Read a different agreement"
	if _, err := store.command(ctx, parent, first); !errors.Is(err, agentCommandConflict) {
		t.Fatalf("expected command conflict: %v", err)
	}

	var workers sync.WaitGroup
	results := make(chan error, 8)
	for range cap(results) {
		workers.Go(func() {
			_, err := store.command(ctx, parent, newAgentTestCommand("create"))
			results <- err
		})
	}
	workers.Wait()
	close(results)
	accepted := 1
	for err := range results {
		switch {
		case err == nil:
			accepted++
		case errors.Is(err, agentCapacity):
		default:
			t.Fatalf("concurrent dispatch: %v", err)
		}
	}
	if accepted != 5 {
		t.Fatalf("accepted %d tasks in one conversation", accepted)
	}

	interrupt := agentCommand{ID: uuid.NewString(), Kind: "interrupt", TaskID: created.ID, Version: 1}
	if _, err := store.command(ctx, parent, interrupt); err != nil {
		t.Fatal(err)
	}
	wake := newAgentTestCommand("wake")
	wake.SessionID = created.SessionID
	woken, err := store.command(ctx, parent, wake)
	if err != nil || woken.Name != created.Name || woken.SessionID != created.SessionID || woken.ID == created.ID {
		t.Fatalf("wake after releasing capacity: %+v %v", woken, err)
	}

	if err := cancelConversationTurn(ctx, db, agentTestAccount, conversation, parent.TurnID); err != nil {
		t.Fatal(err)
	}
	next := startAgentTestTurn(t, db, conversation)
	wake.ID = uuid.NewString()
	woken, err = store.command(ctx, next, wake)
	if err != nil || woken.Name != created.Name || woken.SessionID != created.SessionID || woken.ID == created.ID {
		t.Fatalf("wake from later turn: %+v %v", woken, err)
	}
	foreign := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	wake.ID = uuid.NewString()
	if _, err := store.command(ctx, foreign, wake); !errors.Is(err, agentMissing) {
		t.Fatalf("cross-conversation wake: %v", err)
	}
}

func TestAgentTaskUpdateAndRetryFence(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	store := agentTaskStore{db}
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	created, err := store.command(ctx, parent, newAgentTestCommand("create"))
	if err != nil {
		t.Fatal(err)
	}
	claim := func() *agentAttempt {
		t.Helper()
		attempt, err := store.claim(ctx, parent)
		if err != nil || attempt == nil {
			t.Fatalf("claim agent task: %+v %v", attempt, err)
		}
		if err := store.dispatch(ctx, parent, attempt.ID); err != nil {
			t.Fatal(err)
		}
		return attempt
	}
	first := claim()
	update := newAgentTestCommand("update")
	update.TaskID, update.Version = created.ID, created.Version
	update.Spec.ReportFormat = "JSON"
	updated, err := store.command(ctx, parent, update)
	if err != nil || updated.Version != 2 {
		t.Fatalf("update: %+v %v", updated, err)
	}
	if next, err := store.claim(ctx, parent); next != nil || err != nil {
		t.Fatalf("claimed revised attempt before old execution exited: %+v %v", next, err)
	}
	if err := store.finishAttempt(ctx, parent, first.ID, json.RawMessage(`"old report"`), ""); err != nil {
		t.Fatal(err)
	}
	second := claim()
	if second.Task.Version != 2 || second.Spec.ReportFormat != "JSON" {
		t.Fatalf("claimed wrong task version: %+v", second)
	}
	if err := store.finishAttempt(ctx, parent, second.ID, nil, "UPSTREAM_FAILED"); err != nil {
		t.Fatal(err)
	}
	retry := agentCommand{ID: uuid.NewString(), Kind: "retry", TaskID: created.ID, Version: updated.Version}
	if _, err := store.command(ctx, parent, retry); err != nil {
		t.Fatal(err)
	}
	third := claim()
	if third.Task.Version != second.Task.Version || third.ID == second.ID {
		t.Fatalf("retry should create a different attempt with the same version: %+v", third)
	}
	if err := store.finishAttempt(ctx, parent, second.ID, json.RawMessage(`{"bad":"late"}`), ""); !errors.Is(err, agentConflict) {
		t.Fatalf("completed old attempt again: %v", err)
	}
	if err := store.finishAttempt(ctx, parent, third.ID, json.RawMessage(`{"result":"verified"}`), ""); err != nil {
		t.Fatal(err)
	}
	rows, err := queryRows(ctx, db, `SELECT outcome FROM agent_task_attempts WHERE task_id=$1 ORDER BY started_at`,
		func(row rowScanner) (string, error) {
			var state string
			err := row.Scan(&state)
			return state, err
		}, created.ID)
	if err != nil || len(rows) != 3 || rows[0] != "superseded" || rows[1] != "failed" || rows[2] != "completed" {
		t.Fatalf("unexpected attempt history: %v %v", rows, err)
	}
}

func TestAgentTurnRecovery(t *testing.T) {
	for _, mode := range []string{"postgres", "rabbitmq-outbox", "shutdown-postgres", "shutdown-rabbitmq"} {
		t.Run(mode, func(t *testing.T) {
			db := integrationDB(t)
			ctx := t.Context()
			store := agentTaskStore{db}
			parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
			for range 3 {
				if _, err := store.command(ctx, parent, newAgentTestCommand("create")); err != nil {
					t.Fatal(err)
				}
			}
			completed, err := store.claim(ctx, parent)
			if err != nil || completed == nil {
				t.Fatalf("claim completed task: %+v %v", completed, err)
			}
			if err := store.dispatch(ctx, parent, completed.ID); err != nil {
				t.Fatal(err)
			}
			if err := store.finishAttempt(ctx, parent, completed.ID, json.RawMessage(`"verified"`), ""); err != nil {
				t.Fatal(err)
			}
			unknown, err := store.claim(ctx, parent)
			if err != nil || unknown == nil {
				t.Fatalf("claim unknown task: %+v %v", unknown, err)
			}
			if err := store.dispatch(ctx, parent, unknown.ID); err != nil {
				t.Fatal(err)
			}
			unsent, err := store.claim(ctx, parent)
			if err != nil || unsent == nil {
				t.Fatalf("claim undispatched task: %+v %v", unsent, err)
			}
			shutdown := strings.HasPrefix(mode, "shutdown-")
			rabbit := strings.Contains(mode, "rabbitmq")
			if !shutdown {
				if _, err := db.Exec(ctx, "UPDATE conversation_turns SET lease_expires_at=clock_timestamp() WHERE id=$1", parent.TurnID); err != nil {
					t.Fatal(err)
				}
			}
			if rabbit {
				_, err := db.Exec(ctx, `INSERT INTO message_outbox(id,topic,aggregate_id,published_at)
					VALUES(gen_random_uuid(),$1,$2,clock_timestamp())`, interactiveTopic, parent.TurnID)
				if err != nil {
					t.Fatal(err)
				}
			}
			switch {
			case shutdown:
				if err := yieldAgentExecution(ctx, db, parent, rabbit); err != nil {
					t.Fatal(err)
				}
			case rabbit:
				if err := recoverInteractiveWork(ctx, db); err != nil {
					t.Fatal(err)
				}
			default:
				recovery, err := claimTurn(ctx, db, turnLease())
				if err != nil || !recovery.recovered {
					t.Fatalf("recover expired turn: %+v %v", recovery, err)
				}
			}
			if rabbit {
				var unpublished bool
				err = db.QueryRow(ctx, "SELECT published_at IS NULL FROM message_outbox WHERE topic=$1 AND aggregate_id=$2",
					interactiveTopic, parent.TurnID).Scan(&unpublished)
				if err != nil || !unpublished {
					t.Fatalf("expected redispatch of previously published work: %v %v", unpublished, err)
				}
			}
			var next *turn
			if rabbit {
				next, err = claimInteractiveWork(ctx, db, parent.TurnID)
			} else {
				claim, claimErr := claimTurn(ctx, db, turnLease())
				next, err = claim.turn, claimErr
			}
			if err != nil || next == nil {
				t.Fatalf("claim after recovery: %+v %v", next, err)
			}
			if next.TurnID != parent.TurnID || next.agentLeaseGeneration != parent.agentLeaseGeneration+1 ||
				!next.agentDeadline.Equal(*parent.agentDeadline) {
				t.Fatalf("turn identity, lease generation or deadline lost: %+v", next)
			}
			if accepted, err := appendDelta(ctx, db, parent, "stale", false); err != nil || accepted {
				t.Fatalf("stale worker published a delta: %v %v", accepted, err)
			}
			if _, err := store.command(ctx, parent, newAgentTestCommand("create")); !errors.Is(err, generationInterrupted) {
				t.Fatalf("stale worker command: %v", err)
			}
			current, err := store.claim(ctx, next)
			if err != nil || current == nil || current.Task.ID != unsent.Task.ID || current.ID == unsent.ID {
				t.Fatalf("expected new attempt for the undispatched task: %+v %v", current, err)
			}
			if another, err := store.claim(ctx, next); err != nil || another != nil {
				t.Fatalf("already dispatched or completed task claimed again: %+v %v", another, err)
			}
			var completion, unknownState, assistant string
			err = db.QueryRow(ctx, `SELECT (SELECT status FROM agent_tasks WHERE id=$1),
				(SELECT status FROM agent_tasks WHERE id=$2),
				(SELECT content FROM conversation_messages WHERE id=$3)`, completed.Task.ID, unknown.Task.ID, next.AssistantID).
				Scan(&completion, &unknownState, &assistant)
			if err != nil || completion != "completed" || unknownState != "interrupted" || assistant != "" {
				t.Fatalf("unexpected recovery state: %q %q %q %v", completion, unknownState, assistant, err)
			}
		})
	}
}

func TestAgentSessionReadAfterArchive(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	store := agentTaskStore{db}
	conversation := insertAgentTestConversation(t, db)
	parent := startAgentTestTurn(t, db, conversation)
	agent, err := store.command(ctx, parent, newAgentTestCommand("create"))
	if err != nil {
		t.Fatal(err)
	}
	service := Service{db: db}
	read := func(owner, path string, handler endpoint) (map[string]json.RawMessage, error) {
		t.Helper()
		req := withTestID(httptest.NewRequestWithContext(ctx, "GET", path, nil), conversation)
		chi.RouteContext(req.Context()).URLParams.Add("agentID", agent.SessionID)
		out := httptest.NewRecorder()
		err := handler(&request{Request: req, ResponseWriter: out, account: account{ID: owner}})
		if err != nil {
			return nil, err
		}
		var result map[string]json.RawMessage
		if err := json.Unmarshal(out.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result, nil
	}
	active, err := read(agentTestAccount, "/", service.listAgentSessions)
	var sessions []agentSessionSummary
	if err != nil || json.Unmarshal(active["active"], &sessions) != nil || len(sessions) != 1 ||
		sessions[0].ID != agent.SessionID || sessions[0].Status != "queued" {
		t.Fatalf("active agent list: %s %v", active["active"], err)
	}
	attempt, err := store.claim(ctx, parent)
	if err != nil || attempt == nil {
		t.Fatalf("claim: %+v %v", attempt, err)
	}
	if err := store.dispatch(ctx, parent, attempt.ID); err != nil {
		t.Fatal(err)
	}
	if err := store.finishAttempt(ctx, parent, attempt.ID, json.RawMessage(`"Agreement reviewed"`), ""); err != nil {
		t.Fatal(err)
	}
	if err := cancelConversationTurn(ctx, db, agentTestAccount, conversation, parent.TurnID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, "UPDATE conversations SET archived=true WHERE id=$1", conversation); err != nil {
		t.Fatal(err)
	}
	list, err := read(agentTestAccount, "/", service.listAgentSessions)
	if err != nil || json.Unmarshal(list["items"], &sessions) != nil || len(sessions) != 1 ||
		sessions[0].ID != agent.SessionID || sessions[0].Status != "completed" || string(list["active"]) != "[]" {
		t.Fatalf("archived agent list: %s %v", list["items"], err)
	}
	first, err := read(agentTestAccount, "/?limit=1", service.getAgentSession)
	var before string
	if err != nil || json.Unmarshal(first["nextCursor"], &before) != nil || before == "" {
		t.Fatalf("first activity page: %s %v", first["nextCursor"], err)
	}
	var events []struct{ Kind, Goal, Report string }
	if json.Unmarshal(first["items"], &events) != nil || len(events) != 1 || events[0].Kind != "completed" ||
		events[0].Report != "Agreement reviewed" {
		t.Fatalf("accepted report: %s", first["items"])
	}
	older, err := read(agentTestAccount, "/?limit=2&before="+before, service.getAgentSession)
	if err != nil || json.Unmarshal(older["items"], &events) != nil || len(events) != 2 ||
		events[0].Kind != "started" || events[1].Kind != "create" || events[1].Goal != "Read the agreement" {
		t.Fatalf("older activity page: %s %v", older["items"], err)
	}
	if _, err := read("other-account", "/", service.getAgentSession); !errors.Is(err, conversationMissing) {
		t.Fatalf("cross-account read: %v", err)
	}
}

func TestTrimAgentGoalSummary(t *testing.T) {
	if got := trimAgentGoalSummary("  check\n  revenue \t numbers "); got != "check revenue numbers" {
		t.Fatalf("unexpected trimmed goal: %q", got)
	}
	long := strings.Repeat("测", 260)
	got := trimAgentGoalSummary(long)
	if len([]rune(got)) != 241 || !strings.HasSuffix(got, "…") {
		t.Fatalf("expected 240 runes plus ellipsis, got %d runes: %q", len([]rune(got)), got)
	}
}
