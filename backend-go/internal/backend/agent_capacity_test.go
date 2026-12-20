package backend

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestAgentCapacitySettingsApplyToActiveConversations(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	const owner = "capacity-owner"
	if _, err := db.Exec(ctx, "INSERT INTO accounts(id,role) VALUES ($1,'owner')", owner); err != nil {
		t.Fatal(err)
	}
	service := Service{db: db}
	call := func(method, role, body string, handler endpoint) (agentCapacitySettings, error) {
		t.Helper()
		out := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(ctx, method, "/v1/admin/agent-capacity", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		err := ownerOnly(handler)(&request{Request: req, ResponseWriter: out, id: uuid.NewString(), account: account{ID: owner, Role: role}})
		var settings agentCapacitySettings
		if err == nil && (out.Code != http.StatusOK || json.Unmarshal(out.Body.Bytes(), &settings) != nil) {
			t.Fatalf("unexpected response: %d %s", out.Code, out.Body)
		}
		return settings, err
	}
	save := func(limit int, revision int64) (agentCapacitySettings, error) {
		return call(http.MethodPut, "owner", fmt.Sprintf(`{"limit":%d,"revision":%d}`, limit, revision), service.updateAgentCapacitySettings)
	}
	initial, err := call(http.MethodGet, "owner", "", service.getAgentCapacitySettings)
	if err != nil || initial.Limit != 5 || initial.Revision != 1 {
		t.Fatalf("default settings: %+v %v", initial, err)
	}
	if _, err := call(http.MethodPut, "operator", `{"limit":6,"revision":1}`, service.updateAgentCapacitySettings); !errors.Is(err, forbidden) {
		t.Fatalf("operator write: %v", err)
	}
	if _, err := save(0, initial.Revision); err == nil {
		t.Fatal("zero is not a valid capacity")
	}

	raised, err := save(6, initial.Revision)
	if err != nil || raised.Limit != 6 || raised.Revision != 2 {
		t.Fatalf("raise: %+v %v", raised, err)
	}
	if _, err := save(4, initial.Revision); err == nil {
		t.Fatal("stale write took effect")
	}
	store := agentTaskStore{db}
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	tasks := make([]agentTask, 0, raised.Limit)
	for range raised.Limit {
		task, err := store.command(ctx, parent, newAgentTestCommand("create"))
		if err != nil {
			t.Fatal(err)
		}
		tasks = append(tasks, task)
	}
	if _, err := store.command(ctx, parent, newAgentTestCommand("create")); !errors.Is(err, agentCapacity) {
		t.Fatalf("expected raised limit to stop seventh task: %v", err)
	}

	lowered, err := save(2, raised.Revision)
	if err != nil || lowered.Limit != 2 {
		t.Fatalf("lower: %+v %v", lowered, err)
	}
	attempt, err := store.claim(ctx, parent)
	if err != nil || attempt == nil {
		t.Fatalf("admitted work can still start after lowering capacity: %+v %v", attempt, err)
	}
	if err := store.finishAttempt(ctx, parent, attempt.ID, nil, "FIXTURE_RETRY"); err != nil {
		t.Fatal(err)
	}
	retry := agentCommand{ID: uuid.NewString(), Kind: "retry", TaskID: attempt.Task.ID, Version: attempt.Task.Version}
	wake := newAgentTestCommand("wake")
	wake.SessionID = attempt.Task.SessionID
	for _, c := range []agentCommand{retry, wake, newAgentTestCommand("create")} {
		if _, err := store.command(ctx, parent, c); !errors.Is(err, agentCapacity) {
			t.Fatalf("%s should use the lower live limit: %v", c.Kind, err)
		}
	}
	var active int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM agent_tasks WHERE turn_id=$1 AND status='queued'", parent.TurnID).Scan(&active); err != nil || active != 5 {
		t.Fatalf("lowering capacity changed admitted work: %d %v", active, err)
	}

	// Free four slots independently of the order in which the worker claimed.
	for _, task := range tasks {
		if task.ID == attempt.Task.ID || active == 1 {
			continue
		}
		if _, err := store.command(ctx, parent, agentCommand{
			ID: uuid.NewString(), Kind: "interrupt", TaskID: task.ID, Version: task.Version,
		}); err != nil {
			t.Fatal(err)
		}
		active--
	}
	if _, err := store.command(ctx, parent, retry); err != nil {
		t.Fatalf("released capacity should admit retry: %v", err)
	}
	var auditCount int
	if err := db.QueryRow(ctx, `SELECT count(*) FROM admin_audit_events WHERE action='agent.capacity.settings'
		AND target_id='agent-capacity' AND changes ? 'previousLimit'`).Scan(&auditCount); err != nil || auditCount != 2 {
		t.Fatalf("audit count=%d err=%v", auditCount, err)
	}
}
