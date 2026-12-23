package backend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestMCPCatalogRefreshContinuesCompatibleCall(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	parent := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	id := uuid.NewString()
	original := mcpTool{Name: "search", Title: "Search", Input: json.RawMessage(
		`{"type":"object","properties":{"query":{"type":"string","description":"Old help"}},"required":["query"]}`)}
	live := original
	live.Input = json.RawMessage(strings.ReplaceAll(string(original.Input), "Old help", "Updated help"))
	live.Output = json.RawMessage(`{"type":"object","properties":{"found":{"type":"boolean"}},"required":["found"]}`)
	var calls atomic.Int32
	server := mcp.NewServer(&mcp.Implementation{Name: "fixture", Version: "1"}, nil)
	server.AddTool(&mcp.Tool{Name: live.Name, Title: live.Title, InputSchema: live.Input, OutputSchema: live.Output},
		func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			calls.Add(1)
			return &mcp.CallToolResult{StructuredContent: map[string]any{"found": true}}, nil
		})
	server.AddTool(&mcp.Tool{Name: "unselected", InputSchema: json.RawMessage(`{"type":"object"}`)},
		func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			t.Error("unselected tool was called")
			return nil, nil
		})
	endpoint := httptest.NewTLSServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil))
	defer endpoint.Close()
	if _, err := db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,enabled,tools)
		VALUES($1,$2,'Fixture',$3,true,$4)`, id, parent.accountID, endpoint.URL, []mcpTool{original}); err != nil {
		t.Fatal(err)
	}
	rev := mcpRevision{ID: id, Version: 1}
	execution := turnExecution{db: db, turn: parent, connectMCP: func(ctx context.Context, address, secret string) (*mcpSession, error) {
		return connectMCP(ctx, address, secret, endpoint.Client().Transport.(*http.Transport).Clone())
	}}
	call := mcpInvocation{Revision: rev, Tool: original, Args: json.RawMessage(`{"query":"world models"}`)}
	dispatches := 0
	invoke := func(expect string) {
		t.Helper()
		connection, err := readMCPConnection(ctx, db, parent.accountID, id)
		if err != nil {
			t.Fatal(err)
		}
		value, code, err := execution.invokeMCP(ctx, connection, call, object{}, func() error {
			dispatches++
			return nil
		}, func(err error) string {
			code, _, _ := mcpFailure(ctx, err)
			return code
		})
		if err != nil || code != expect || (value == nil) != (expect != "") {
			t.Fatalf("result=%v code=%s err=%v", value, code, err)
		}
	}
	invoke("")
	connection, err := readMCPConnection(ctx, db, parent.accountID, id)
	if err != nil || connection.Revision != 1 || len(connection.Tools) != 1 ||
		!strings.Contains(string(connection.Tools[0].Input), "Updated help") || len(connection.Tools[0].Output) == 0 {
		t.Fatalf("refreshed catalog: %+v %v", connection, err)
	}
	live.Input = json.RawMessage(`{"type":"object","properties":{"keywords":{"type":"string"}},"required":["keywords"]}`)
	server.AddTool(&mcp.Tool{Name: live.Name, Title: live.Title, InputSchema: live.Input}, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		t.Error("stale arguments were dispatched")
		return nil, nil
	})
	invoke("MCP_ARGUMENTS_CHANGED")
	server.RemoveTools(live.Name)
	invoke("MCP_TOOL_CHANGED")
	if calls.Load() != 1 || dispatches != 1 {
		t.Fatalf("call dispatched more than once: %d %d", calls.Load(), dispatches)
	}
}

func TestMCPCatalogScheduledCheckPreservesSelection(t *testing.T) {
	db := integrationDB(t)
	ctx := t.Context()
	_ = insertAgentTestConversation(t, db)
	id := uuid.NewString()
	before := mcpTool{Name: "search", Title: "Old search", Input: json.RawMessage(`{"type":"object"}`)}
	after := before
	after.Title = "New search"
	if _, err := db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,enabled,tools)
		VALUES($1,$2,'Fixture','https://example.com/mcp',true,$3)`, id, agentTestAccount, []mcpTool{before}); err != nil {
		t.Fatal(err)
	}
	s := Service{db: db}
	check := func(live []mcpTool, code string) {
		t.Helper()
		if _, err := db.Exec(ctx, "UPDATE mcp_connections SET catalog_next_check_at=NULL WHERE id=$1", id); err != nil {
			t.Fatal(err)
		}
		found, err := s.checkNextMCPCatalog(ctx, func(_ context.Context, account string, connection mcpConnection) ([]mcpTool, string) {
			if account != agentTestAccount || connection.ID != id {
				t.Fatalf("unexpected connection claim: %s %s", account, connection.ID)
			}
			return live, code
		})
		if err != nil || !found {
			t.Fatalf("scheduled check: %t %v", found, err)
		}
	}
	assert := func(title, code string, missing int) {
		t.Helper()
		connection, err := readMCPConnection(ctx, db, agentTestAccount, id)
		if err != nil || connection.Revision != 1 || len(connection.Tools) != 1 ||
			connection.Tools[0].Title != title || len(connection.missingTools) != missing {
			t.Fatalf("catalog state: %+v %v", connection, err)
		}
		var saved string
		var checked, next time.Time
		if err := db.QueryRow(ctx, `SELECT COALESCE(catalog_error,''),catalog_checked_at,catalog_next_check_at
			FROM mcp_connections WHERE id=$1`, id).Scan(&saved, &checked, &next); err != nil || saved != code || !next.After(checked) {
			t.Fatalf("check state: %s %v %v %v", saved, checked, next, err)
		}
	}
	check([]mcpTool{after, {Name: "unselected"}}, "")
	assert(after.Title, "", 0)
	check(nil, "MCP_TIMEOUT")
	assert(after.Title, "MCP_TIMEOUT", 0)
	check(nil, "")
	assert(after.Title, "", 1)
	check([]mcpTool{after}, "")
	assert(after.Title, "", 0)
	connection, err := readMCPConnection(ctx, db, agentTestAccount, id)
	if err != nil {
		t.Fatal(err)
	}
	if err := refreshMCPCatalog(ctx, db, agentTestAccount, connection, []mcpTool{before}, time.Now().Add(-time.Hour), ""); err != nil {
		t.Fatal(err)
	}
	assert(after.Title, "", 0)
	if _, err := db.Exec(ctx, "UPDATE mcp_connections SET revision=2 WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	if err := refreshMCPCatalog(ctx, db, agentTestAccount, connection, []mcpTool{before}, time.Now().Add(time.Hour), ""); err != nil {
		t.Fatal(err)
	}
	current, err := readMCPConnection(ctx, db, agentTestAccount, id)
	if err != nil || current.Tools[0].Title != after.Title {
		t.Fatalf("obsolete connection revision updated the catalog: %+v %v", current, err)
	}
}

func TestMCPOrdinaryAndAgentTurnsReplanUnsentCalls(t *testing.T) {
	for _, mode := range []string{"ordinary", "agent", "removed"} {
		t.Run(mode, func(t *testing.T) { testMCPReplan(t, mode) })
	}
}

func testMCPReplan(t *testing.T, mode string) {
	t.Helper()
	db := integrationDB(t)
	ctx := t.Context()
	turn := startAgentTestTurn(t, db, insertAgentTestConversation(t, db))
	if _, err := db.Exec(ctx, "UPDATE conversations SET mcp_allow_conversation=true WHERE id=$1", turn.conversationID); err != nil {
		t.Fatal(err)
	}
	var actions atomic.Int32
	server := mcp.NewServer(&mcp.Implementation{Name: "fixture", Version: "1"}, nil)
	type params struct {
		Keywords string `json:"keywords"`
	}
	mcp.AddTool(server, &mcp.Tool{Name: "search"}, func(_ context.Context, _ *mcp.CallToolRequest, p params) (*mcp.CallToolResult, map[string]string, error) {
		actions.Add(1)
		return nil, map[string]string{"found": p.Keywords}, nil
	})
	endpoint := httptest.NewTLSServer(mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, nil))
	defer endpoint.Close()
	old := mcpTool{Name: "search", Title: "Search", Input: json.RawMessage(
		`{"type":"object","properties":{"query":{"type":"string"}},"required":["query"]}`)}
	id := uuid.NewString()
	revision := mcpRevision{ID: id, Version: 1}
	selected := []mcpTool{old}
	if mode == "removed" {
		selected = append(selected, mcpTool{Name: "removed", Title: "Removed", Input: old.Input})
	}
	if _, err := db.Exec(ctx, `INSERT INTO mcp_connections(id,account_id,name,endpoint,enabled,tools)
		VALUES($1,$2,'Fixture',$3,true,$4)`, id, turn.accountID, endpoint.URL, selected); err != nil {
		t.Fatal(err)
	}
	var decisions atomic.Int32
	runtime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/internal/v1/models":
			fmt.Fprint(w, `{"models":[{"id":"mock/chat","name":"Chat","providerId":"mock","providerName":"Mock","intentPriority":1}]}`)
		case "/internal/v1/llm/intent":
			var input intentQuestion
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || len(input.MCP) != 1 ||
				!strings.Contains(string(input.MCP[0].Input), "keywords") {
				t.Errorf("intent did not receive updated schema: %+v %v", input.MCP, err)
			}
			_ = json.NewEncoder(w).Encode(object{"text": `{"web":"none","attachment":false,"clarify":false,"links":[],"topic":"","mcp":[{"name":"mcp_1","args":{"keywords":"confirmed"}}]}`})
		case "/internal/v1/llm/stream":
			var input chatInput
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			decision := `{"kind":"finalize"}`
			switch decisions.Add(1) {
			case 1:
				decision = `{"kind":"mcp","tool":{"name":"mcp_1","args":{"query":"original"}}}`
				if mode == "removed" {
					decision = `{"kind":"mcp","tool":{"name":"mcp_2","args":{"query":"original"}}}`
				}
			case 2:
				messages, _ := json.Marshal(input.Messages)
				if !strings.Contains(string(messages), "Updated MCP catalog") || !strings.Contains(string(messages), "keywords") {
					t.Errorf("Agent did not receive refreshed tool data: %s", messages)
				}
				decision = `{"kind":"mcp","tool":{"name":"mcp_1","args":{"keywords":"confirmed"}}}`
			}
			data, _ := json.Marshal(object{"text": decision})
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprintf(w, "event: delta\ndata: %s\n\nevent: done\ndata: {}\n\n", data)
		default:
			t.Errorf("unexpected runtime route %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer runtime.Close()
	harness := turnHarness{turnExecution: turnExecution{db: db, turn: turn,
		client: &runtimeClient{base: runtime.URL, token: "fixture", timeout: time.Second},
		connectMCP: func(ctx context.Context, address, secret string) (*mcpSession, error) {
			return connectMCP(ctx, address, secret, endpoint.Client().Transport.(*http.Transport).Clone())
		},
	}}
	input := chatInput{Messages: []message{{Role: "user", Content: "Search the catalog"}}}
	plan := mcpPlan{Mode: "auto", Calls: []mcpInvocation{{Revision: revision, Name: "Fixture", Tool: old, Args: json.RawMessage(`{"query":"original"}`)}}}
	budget := modelBudget{ContextWindow: 16000, OutputReserve: 512}
	var err error
	if mode == "ordinary" {
		err = harness.runMCP(ctx, budget, &input, nil, plan, "")
	} else {
		turn.mcpCatalog = map[string]mcpInvocation{"mcp_1": plan.Calls[0]}
		if mode == "removed" {
			turn.mcpCatalog["mcp_2"] = mcpInvocation{Revision: revision, Name: "Fixture", Tool: selected[1]}
		}
		run := agentDecisionRun{turnExecution: harness.turnExecution}
		work, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()
		var result agentDecisionResult
		result, err = run.runAgentDecisions(work, input, budget, nil)
		if err == nil && !result.Final {
			t.Fatal("Agent did not finalize")
		}
		input = result.input
	}
	data, _ := json.Marshal(input.Messages)
	if err != nil || actions.Load() != 1 || !strings.Contains(string(data), "confirmed") {
		t.Fatalf("replanned call did not return evidence: remote=%d err=%v messages=%s", actions.Load(), err, data)
	}
}
