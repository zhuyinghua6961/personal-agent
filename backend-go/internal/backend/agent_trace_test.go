package backend

import (
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strconv"
	"testing"

	"github.com/go-chi/chi/v5"
)

func TestAdminAgentTraceIsTurnScopedAndResumable(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	turn := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	store := agentTaskStore{db}
	first, err := store.command(ctx, turn, newAgentTestCommand("create"))
	if err != nil {
		t.Fatal(err)
	}
	foreign := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	if _, err := store.command(ctx, foreign, newAgentTestCommand("create")); err != nil {
		t.Fatal(err)
	}

	service := Service{db: db}
	read := func(role string) ([]byte, error) {
		req := withTestID(httptest.NewRequestWithContext(ctx, "GET", "/", nil), turn.conversationID)
		chi.RouteContext(req.Context()).URLParams.Add("turnID", turn.TurnID)
		out := httptest.NewRecorder()
		err := ownerOnly(service.listTurnAgentTrace)(&request{Request: req, ResponseWriter: out, account: account{
			ID: agentTestAccount, Role: role,
		}})
		return out.Body.Bytes(), err
	}
	if _, err := read("operator"); !errors.Is(err, forbidden) {
		t.Fatalf("operator read: %v", err)
	}
	body, err := read("owner")
	var snapshot struct {
		Items   []agentActivity
		Cursor  string `json:"lastActivityId"`
		Running bool
	}
	if err != nil || json.Unmarshal(body, &snapshot) != nil || !snapshot.Running || len(snapshot.Items) != 1 ||
		snapshot.Items[0].SessionID != first.SessionID || snapshot.Cursor != snapshot.Items[0].ID {
		t.Fatalf("owner snapshot: %s %v", body, err)
	}
	cursor, err := strconv.ParseInt(snapshot.Cursor, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	if err := cancelConversationTurn(ctx, db, agentTestAccount, turn.conversationID, turn.TurnID); err != nil {
		t.Fatal(err)
	}
	delta, closed, err := service.turnAgentActivity(ctx, turn.TurnID, cursor)
	if err != nil || !closed || len(delta) != 1 || delta[0].Kind != "interrupted" || delta[0].TaskID != first.ID {
		t.Fatalf("stream resume: %+v closed=%t err=%v", delta, closed, err)
	}
	var auditCount int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM admin_audit_events WHERE action='conversation_trace.agents.read'").Scan(&auditCount); err != nil || auditCount != 1 {
		t.Fatalf("audit count=%d err=%v", auditCount, err)
	}
}
