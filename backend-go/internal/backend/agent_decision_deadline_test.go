package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestAgentDecisionDeadlineUsesCompletedReport(t *testing.T) {
	db := integrationDB(t)
	turn := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	parent, stop := context.WithTimeout(t.Context(), 4*time.Second)
	defer stop()
	store := agentTaskStore{db}
	var decisions atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var action string
		switch decisions.Add(1) {
		case 1:
			action = `{"kind":"create","spec":{"goal":"Check the first source","reportFormat":"Markdown"}}`
		case 2:
			action = `{"kind":"create","spec":{"goal":"Check the second source","reportFormat":"Markdown"}}`
		case 3:
			first, err := store.claim(r.Context(), turn)
			if err != nil || first == nil {
				t.Errorf("claim first: %+v %v", first, err)
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			second, err := store.claim(r.Context(), turn)
			if err != nil || second == nil {
				t.Errorf("claim second: %+v %v", second, err)
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			err = store.dispatch(r.Context(), turn, first.ID)
			if err == nil {
				err = store.finishAttempt(r.Context(), turn, first.ID, json.RawMessage(`"Verified first source"`), "")
			}
			if err != nil {
				t.Errorf("commit first report: %v", err)
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			action = fmt.Sprintf(`{"kind":"wait_all","tasks":[{"taskId":%q,"version":1},{"taskId":%q,"version":1}]}`, first.Task.ID, second.Task.ID)
		default:
			t.Error("deadline recovery should not make another model decision")
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		frame, _ := marshalJSON(object{"text": action})
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", frame)
	}))
	defer runtime.Close()

	execution := agentDecisionRun{turnExecution: turnExecution{
		db: db, turn: turn, client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: time.Second},
	}}
	input := chatInput{contextInput: contextInput{ModelID: "mock/chat"},
		Messages: []message{{Role: "user", Content: "Check two sources"}}}
	result, err := execution.runAgentDecisions(parent, input, modelBudget{ContextWindow: 16000, OutputReserve: 1024}, nil)
	if err != nil || !result.Final || result.State == nil || len(result.State.Tasks) != 1 || decisions.Load() != 3 || parent.Err() != nil {
		t.Fatalf("expected one completed report to reach final answering while the parent can still answer: %+v %v", result.State, err)
	}
	evidence, err := marshalJSON(result.input.Messages)
	if err != nil || !strings.Contains(string(evidence), "Verified first source") ||
		!strings.Contains(string(evidence), "did not produce a usable report") {
		t.Fatalf("final answer input missing completed report or its coverage limitation: %s %v", evidence, err)
	}
	var savedCode string
	if err := db.QueryRow(t.Context(), `SELECT action->>'recoveryCode' FROM agent_decisions
		WHERE turn_id=$1 AND action->>'kind'='finalize' AND action_result->>'final'='true'`, turn.TurnID).Scan(&savedCode); err != nil ||
		savedCode != "AGENT_DECISION_TIMEOUT" {
		t.Fatalf("deadline handoff was not committed: %q %v", savedCode, err)
	}
}

// Model a socket deadline becoming visible before the context timer is scheduled.
type agentDeadlineTestContext struct {
	context.Context
	deadline time.Time
}

func (c agentDeadlineTestContext) Deadline() (time.Time, bool) {
	return c.deadline, true
}

func TestAgentDecisionDeadlineRecognizesDatabaseSocketTimeout(t *testing.T) {
	socketErr := fmt.Errorf("write failed: %w", &net.OpError{Op: "write", Net: "tcp", Err: os.ErrDeadlineExceeded})
	expired := agentDeadlineTestContext{Context: t.Context(), deadline: time.Now().Add(-time.Second)}
	active := agentDeadlineTestContext{Context: t.Context(), deadline: time.Now().Add(time.Minute)}
	if !agentDecisionBudgetExhausted(expired, socketErr) {
		t.Fatal("database write timeout at the decision deadline must allow finalization")
	}
	if agentDecisionBudgetExhausted(active, socketErr) {
		t.Fatal("database write timeout before the decision deadline must propagate")
	}
	if agentDecisionBudgetExhausted(expired, agentCommandInvalid) {
		t.Fatal("a non-timeout error at the decision deadline must propagate")
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if agentDecisionBudgetExhausted(agentDeadlineTestContext{Context: cancelled, deadline: expired.deadline}, socketErr) {
		t.Fatal("cancelled work must not trigger finalization")
	}
}
