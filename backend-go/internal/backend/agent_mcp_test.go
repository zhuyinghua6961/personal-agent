package backend

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAgentMCPUsesMainCatalogAndConsent(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	tool := mcpTool{
		Name:  "lookup",
		Title: "Lookup order",
		Input: json.RawMessage(`{"type":"object","required":["id"],"properties":{"id":{"type":"string"}},"additionalProperties":false}`),
	}
	connectionID := uuid.NewString()
	if _, err := db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,automatic,enabled,tools)
		VALUES($1,$2,'Orders','https://example.com/mcp',true,true,$3)`, connectionID, agentTestAccount, []mcpTool{tool}); err != nil {
		t.Fatal(err)
	}
	parent.mcpSnapshot = []mcpRevision{{ID: connectionID, Version: 1}}
	parent.mcpSelection = &mcpSelection{Mode: "auto"}
	e := turnExecution{db: db, turn: parent}
	if _, err := e.mcpCatalog(ctx, "Lookup order", nil); err != nil {
		t.Fatal(err)
	}
	run := agentDecisionRun{turnExecution: e}
	calls := []struct {
		action string
		code   string
	}{
		{`{"kind":"mcp","tool":{"name":"mcp_1","args":{"id":"42"}}}`, "MCP_CONFIRMATION_REQUIRED"},
		{`{"kind":"mcp","tool":{"name":"mcp_3","args":{"id":"42"}}}`, "MCP_INVALID_ARGUMENTS"},
		{`{"kind":"mcp","tool":{"name":"mcp_1","args":{"id":42}}}`, "MCP_INVALID_ARGUMENTS"},
	}
	if tools := run.agentMCPTools(); len(tools) != 1 || tools[0].ID != "mcp_1" {
		t.Fatalf("unexpected inherited catalog: %+v", tools)
	}
	for i, test := range calls {
		position := i + 1
		if _, err := db.Exec(ctx, `INSERT INTO agent_decisions(turn_id,position,model_call_id,instruction_cursor,action)
			VALUES ($1,$2,$3,0,$4)`, parent.TurnID, position, uuid.NewString(), test.action); err != nil {
			t.Fatal(err)
		}
		result, err := run.executeAgentDecision(ctx, position, nil, time.Now())
		if err != nil || result.Error != test.code || result.MCP != nil {
			t.Fatalf("MCP decision %d: %+v %v", position, result, err)
		}
	}
	var dispatched int
	if err := db.QueryRow(ctx, "SELECT count(*) FROM agent_decisions WHERE turn_id=$1 AND action_started_at IS NOT NULL",
		parent.TurnID).Scan(&dispatched); err != nil || dispatched != 0 {
		t.Fatalf("a blocked MCP call was marked for dispatch: count=%d err=%v", dispatched, err)
	}
}
