package backend

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestLocalWorkspaceRoutesReceiptsAndTraceByDevice(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	id, device := insertAgentTestConversation(t, db), uuid.NewString()
	if _, err := db.Exec(ctx, "UPDATE conversations SET local_device_id=$2 WHERE id=$1", id, device); err != nil {
		t.Fatal(err)
	}
	turn := startAgentTestTurn(t, db, id)
	local := context.WithValue(ctx, localDeviceKey{}, device)
	other := context.WithValue(ctx, localDeviceKey{}, uuid.NewString())
	for _, inaccessible := range []context.Context{ctx, other} {
		if _, err := ownedConversation(inaccessible, db, agentTestAccount, id, false); !errors.Is(err, conversationMissing) {
			t.Fatalf("local session visible outside originating device: %v", err)
		}
	}
	if _, err := ownedConversation(local, db, agentTestAccount, id, false); err != nil {
		t.Fatalf("originating device cannot load local session: %v", err)
	}
	callID := uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO agent_decisions (turn_id,position,model_call_id,instruction_cursor) VALUES ($1,1,$2,0)",
		turn.TurnID, callID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO agent_local_tool_calls(call_id,turn_id,tool,arguments,expires_at)
		VALUES ($1,$2,'local_delete','{"paths":["fixture.txt"]}',clock_timestamp()+interval '1 minute')`, callID, turn.TurnID); err != nil {
		t.Fatal(err)
	}
	service := Service{db: db}
	receipt := func(scope context.Context, status string) error {
		body := `{"callId":"` + callID + `","status":"` + status + `","trace":[{"state":"denied"}]}`
		req := httptest.NewRequestWithContext(scope, "POST", "/", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		return service.submitLocalToolReceipt(&request{Request: req, ResponseWriter: httptest.NewRecorder(),
			account: account{ID: agentTestAccount}}, id, turn.TurnID)
	}
	if err := receipt(other, "succeeded"); !errors.Is(err, conversationMissing) {
		t.Fatalf("receipt from another device: %v", err)
	}
	for range 2 {
		if err := receipt(local, "denied"); err != nil {
			t.Fatalf("identical receipt failed: %v", err)
		}
	}
	if err := receipt(local, "succeeded"); !errors.Is(err, localToolClosed) {
		t.Fatalf("accepted a conflicting result: %v", err)
	}
	if calls, err := pendingLocalCalls(local, db, id); err != nil || len(calls) != 0 {
		t.Fatalf("completed call redispatched: %v %v", calls, err)
	}
	if events, err := service.eventPage(ctx, agentTestAccount, 0); err != nil || len(events) != 0 {
		t.Fatalf("desktop events leaked to cloud: %v %v", events, err)
	}
	if events, err := service.eventPage(local, agentTestAccount, 0); err != nil || len(events) == 0 {
		t.Fatalf("desktop events missing: %v %v", events, err)
	}
	req := withTestID(httptest.NewRequestWithContext(ctx, "GET", "/?channel=desktop&conversationId="+id, nil), id)
	out := httptest.NewRecorder()
	err := ownerOnly(service.listTurnTraces)(&request{Request: req, ResponseWriter: out, account: account{ID: agentTestAccount, Role: "owner"}})
	var listing struct {
		Items []struct{ Channel, ConversationID string }
	}
	if err != nil || json.Unmarshal(out.Body.Bytes(), &listing) != nil || len(listing.Items) != 1 ||
		listing.Items[0].Channel != "desktop" || listing.Items[0].ConversationID != id {
		t.Fatalf("desktop trace filter: %s %v", out.Body, err)
	}
}

func TestLocalToolResultPreviewInConversationDetail(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	id, device := insertAgentTestConversation(t, db), uuid.NewString()
	if _, err := db.Exec(ctx, "UPDATE conversations SET local_device_id=$2 WHERE id=$1", id, device); err != nil {
		t.Fatal(err)
	}
	turn := startAgentTestTurn(t, db, id)
	for index, fixture := range []struct {
		kind, key, status string
		result            object
	}{
		{"skill", "agent-skill:", "completed", object{"skill": object{"content": "actual skill output"}}},
		{"mcp_tool", "agent-mcp:", "completed", object{"mcp": object{"result": object{"text": strings.Repeat("研", 6100)}}}},
		{"mcp_tool", "agent-mcp:", "failed", object{"mcp": object{"result": "failed private output"}}},
	} {
		call := uuid.NewString()
		if _, err := db.Exec(ctx, `INSERT INTO agent_decisions (turn_id,position,model_call_id,instruction_cursor,action,action_result)
			VALUES ($1,$2,$3,0,'{}',$4)`, turn.TurnID, index+1, call, fixture.result); err != nil {
			t.Fatal(err)
		}
		if err := recordStep(ctx, db, turn, executionStep{key: fixture.key + call, kind: fixture.kind}, fixture.status, "", ""); err != nil {
			t.Fatal(err)
		}
	}
	var public string
	if err := db.QueryRow(ctx, "SELECT "+publicTurnStepsJSON+" FROM conversation_turns t WHERE t.id=$1", turn.TurnID).Scan(&public); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(public, "localResultPreview") {
		t.Fatalf("tool preview leaked through the shared projection: %s", public)
	}
	service := Service{db: db}
	local := context.WithValue(ctx, localDeviceKey{}, device)
	req := withTestID(httptest.NewRequestWithContext(local, "GET", "/?limit=4", nil), id)
	out := httptest.NewRecorder()
	err := service.conversationDetail(&request{Request: req, ResponseWriter: out, account: account{ID: agentTestAccount}})
	var detail struct {
		Messages []struct {
			Steps []struct {
				Kind, Status       string
				LocalResultPreview *struct {
					Content   string
					Truncated bool
				}
			}
		}
	}
	if err != nil || json.Unmarshal(out.Body.Bytes(), &detail) != nil {
		t.Fatalf("local conversation detail: %v %s", err, out.Body)
	}
	count := 0
	for _, message := range detail.Messages {
		for _, step := range message.Steps {
			preview := step.LocalResultPreview
			switch {
			case step.Kind == "skill":
				if preview == nil || preview.Content != "actual skill output" || preview.Truncated {
					t.Fatalf("unexpected skill preview: %v", preview)
				}
				count++
			case step.Kind == "mcp_tool" && step.Status == "completed":
				if preview == nil || len([]rune(preview.Content)) != 6000 || !preview.Truncated {
					t.Fatal("MCP preview was not correctly bounded")
				}
				count++
			case preview != nil:
				t.Fatal("unexpected preview on a failed or unrelated step")
			}
		}
	}
	if count != 2 {
		t.Fatalf("missing local result previews: %d", count)
	}
}
